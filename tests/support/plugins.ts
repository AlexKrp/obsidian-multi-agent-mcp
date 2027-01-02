/** Stand-ins with the shape Templater 2.27 and Smart Connections 4.7 really have, read from the running plugins. */

import { runInNewContext } from 'node:vm';

import type { MockApp } from '../mocks/obsidian.js';

type Functions = Record<string, unknown>;
interface Config { readonly target_file: { readonly path: string; readonly basename: string; readonly parent: { readonly path: string } } }

class Module {
	[key: string]: unknown;
	config: Config | null = null;
	made: Functions = {};
	constructor(readonly name: string, private readonly names: readonly string[], generators: Functions) {
		Object.assign(this, generators);
	}
	init(): void {
		this.made = Object.fromEntries(this.names.map((name) => [name, (this[`generate_${name}`] as () => unknown).call(this)]));
	}
}

export function withPlugins(mock: MockApp, plugins: Readonly<Record<string, object>>): MockApp {
	// Obsidian gives every loaded plugin its manifest.
	Object.values(plugins).forEach((plugin) => Object.assign(plugin, { manifest: { version: '99.0.0' } }));
	return Object.assign(mock, { plugins: { enabledPlugins: new Set(Object.keys(plugins)), plugins } });
}

/** `acted` lists what a template did outside its own text. */
export function fakeTemplater(mock: MockApp, templatesFolder: string) {
	const acted: string[] = [];
	const act = (what: string) => () => async () => {
		acted.push(what);
		return '';
	};
	class Generator {
		readonly internal_functions: { readonly modules_array: readonly Module[] };
		readonly user_functions = { user_system_functions: { plugin: {}, generate_object: async (_: object): Promise<object> => ({ shell: act('shell')() }) } };
		constructor(readonly plugin: { templater: { current_functions_object: object; parser: { parse_commands(text: string, functions: object): Promise<string> } } }) {
			const file: Module = new Module('file', ['move', 'rename', 'create_new', 'cursor_append', 'cursor', 'include', 'folder'], {
				generate_move: act('move'), generate_rename: act('rename'), generate_create_new: act('create_new'), generate_cursor_append: act('cursor_append'),
				generate_cursor: () => () => '<% tp.file.cursor() %>',
				generate_folder: () => () => file.config?.target_file.parent.path,
				generate_include: () => async (link: string) => {
					const included = mock.vault.getFileByPath(`${link.slice(2, -2)}.md`);
					return plugin.templater.parser.parse_commands(included === null ? '' : await mock.vault.read(included), plugin.templater.current_functions_object);
				},
				generate_content: async () => mock.vault.read(file.config?.target_file as never),
			});
			this.internal_functions = {
				modules_array: [
					file,
					new Module('system', ['prompt', 'suggester', 'multi_suggester', 'clipboard'], {
						generate_prompt: act('prompt'), generate_suggester: act('suggester'), generate_multi_suggester: act('multi_suggester'), generate_clipboard: act('clipboard'),
					}),
					new Module('web', ['request'], { generate_request: act('request') }),
					new Module('hooks', ['on_all_templates_executed'], { generate_on_all_templates_executed: act('hook') }),
				],
			};
		}
		async init() { this.internal_functions.modules_array.forEach((module) => module.init()); }
		async teardown() { /* nothing is held */ }
		async generate_object(config: Config) {
			const made: Functions = {};
			for (const module of this.internal_functions.modules_array) {
				module.config = config;
				made[module.name] = { ...module.made };
			}
			const file = this.internal_functions.modules_array[0] as Module;
			Object.assign(made['file'] as object, { title: config.target_file.basename, content: await (file['generate_content'] as () => Promise<string>)() });
			return { ...made, user: await this.user_functions.user_system_functions.generate_object(config) };
		}
	}
	const plugin = {
		settings: { templates_folder: templatesFolder },
		templater: {
			files_with_pending_templates: new Set<string>(),
			current_functions_object: {},
			create_running_config: (template_file: unknown, target_file: unknown, run_mode: number) => ({ template_file, target_file, run_mode }),
			parser: {
				async parse_commands(text: string, tp: object): Promise<string> {
					let made = '';
					for (const [index, part] of text.split(/<%|%>/).entries()) {
						made += index % 2 === 0 ? part : String(await runInNewContext(`(${part})`, { tp }));
					}
					return made;
				},
			},
			functions_generator: null as unknown as Generator,
		},
	};
	plugin.templater.functions_generator = new Generator(plugin);
	return { plugin, acted };
}

export interface IndexedNote {
	readonly path: string;
	readonly vec?: readonly number[];
	readonly mtime?: number;
	readonly sections?: readonly { readonly line: number; readonly vec: readonly number[] }[];
}

/** An index over two-number vectors. `vectors` says what the model makes of each query. */
export function fakeSmartConnections(notes: readonly IndexedNote[], vectors: Readonly<Record<string, readonly number[]>>) {
	const collection = (items: Readonly<Record<string, { path: string; vec?: readonly number[] | undefined }>>) => ({
		items: Object.fromEntries(Object.entries(items).map(([key, item]) => [key, Object.assign(item, {
			filter: (options: { key_starts_with?: string; exclude_key_starts_with?: string }) =>
				key.startsWith(options.key_starts_with ?? '') &&
				(options.exclude_key_starts_with === undefined || !key.startsWith(options.exclude_key_starts_with)),
		})])),
	});
	const sources = Object.fromEntries(notes.map((note) => [note.path, { path: note.path, vec: note.vec, last_import: { mtime: note.mtime ?? 0 } }]));
	const blocks = Object.fromEntries(notes.flatMap(({ path, sections }) =>
		(sections ?? []).map(({ line, vec }) => [`${path}#${String(line)}`, { path: `${path}#${String(line)}`, vec, lines: [line, line + 1], source: sources[path] }])));
	return {
		env: {
			state: 'loaded',
			/** Since 4.7.3 true, and the state then stays 'init' until somebody calls `load`. */
			defer_loading: undefined as boolean | undefined,
			load: async (): Promise<unknown> => undefined,
			smart_sources: { ...collection(sources), embed_model: { embed: async ({ embed_input }: { embed_input: string }) => ({ vec: vectors[embed_input] }) } },
			smart_blocks: collection(blocks),
		},
	};
}
