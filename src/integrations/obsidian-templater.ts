/** Templater behind `TemplatePort`. It is a program runner, so most of this file is about what it may not do. */

import type { App, TFile } from 'obsidian';

import type { TemplatePort } from '../core/vault/ports.js';
import { isInside } from '../core/vault/paths.js';
import { ApiError } from '../errors.js';
import { pluginOf } from './dependencies-obsidian.js';

const RENDER_LIMIT_MS = 10_000;
/** Templater looks at a new file 300 ms after it appears. */
const HOLD_MS = 2_000;

/** Functions that act outside the text being made, or wait for a person. */
const REFUSED: Readonly<Record<string, readonly string[]>> = {
	file: ['move', 'rename', 'create_new', 'cursor_append'],
	system: ['multi_suggester', 'clipboard'],
	hooks: ['on_all_templates_executed'],
};

/** What `tp.app` may not do: the plan would then write before anybody saw it. */
const WRITES: ReadonlySet<string | symbol> = new Set([
	'create', 'createBinary', 'createFolder', 'modify', 'modifyBinary', 'append', 'appendBinary', 'process', 'delete', 'trash', 'rename', 'copy',
	'write', 'writeBinary', 'mkdir', 'rmdir', 'remove', 'trashLocal', 'trashSystem',
	'renameFile', 'trashFile', 'processFrontMatter', 'createNewMarkdownFile',
]);
const MAX_CHOICES_IN_ERROR = 50;

type Module = Record<string, unknown> & { readonly name?: string };

/** The parts of Templater used here. None is a public API, so `partsOf` checks each one. */
interface Generator {
	readonly internal_functions: { readonly modules_array: readonly Module[] };
	init(): Promise<void>;
	teardown(): Promise<void>;
	generate_object(config: object): Promise<object>;
}
interface Templater {
	readonly functions_generator: { readonly constructor: new (plugin: unknown) => Generator };
	readonly parser: { parse_commands(text: string, functions: object): Promise<string> };
	create_running_config(template: TFile, target: TFile, mode: number): object;
	current_functions_object: object;
}
interface TemplaterPlugin {
	readonly settings?: { readonly templates_folder?: unknown };
	readonly templater?: Partial<Templater> & { readonly files_with_pending_templates?: unknown };
}

const templaterOf = (app: App): TemplaterPlugin | null => pluginOf(app, 'templater');

function unsupported(): ApiError {
	return new ApiError('INTEGRATION_UNAVAILABLE', 'This version of Templater works differently inside, so its templates cannot be used.', {
		retryable: false,
		details: { feature: 'templates' },
	});
}

function invalid(message: string, parameters: Readonly<Record<string, unknown>> = { field: 'operation' }, cause?: unknown): ApiError {
	return new ApiError('INVALID_ARGUMENT', message, {
		retryable: false,
		recovery: { action: 'correct_request_parameters', tool: 'plan_changes', parameters },
		cause,
	});
}

/** `target` without its writing functions. `parts` stand in for the properties of the same name. */
function readOnly<T extends object>(target: T, refuse: (what: string) => never, parts: Readonly<Record<string | symbol, unknown>> = {}): T {
	return new Proxy(target, {
		get(from, name) {
			if (Object.hasOwn(parts, name)) {
				return parts[name];
			}
			if (WRITES.has(name)) {
				return () => refuse(`app…${String(name)}`);
			}
			const value: unknown = Reflect.get(from, name);
			return typeof value === 'function' ? (value.bind(from) as unknown) : value;
		},
	});
}

/** Run `create` so that Templater does not run the new note as a template, whatever its settings say. */
export async function withoutTemplater(app: App, path: string, create: () => Promise<unknown>): Promise<void> {
	const pending = templaterOf(app)?.templater?.files_with_pending_templates;
	if (!(pending instanceof Set) || pending.has(path)) {
		await create();
		return;
	}
	pending.add(path);
	try {
		await create();
	} finally {
		setTimeout(() => pending.delete(path), HOLD_MS);
	}
}

export function createTemplaterPort(app: App): TemplatePort {
	const { vault, metadataCache } = app;

	const folder = (): string | null => {
		const set = templaterOf(app)?.settings?.templates_folder;
		const path = typeof set === 'string' ? set.replace(/^\/+|\/+$/g, '') : '';
		return path === '' ? null : path;
	};

	/** A stand-in for the note that does not exist yet, so `tp.file.title` and the like are right. */
	function noteToBe(path: string, like: TFile): TFile {
		const cut = path.lastIndexOf('/');
		const name = path.slice(cut + 1);
		const parentPath = cut < 0 ? '/' : path.slice(0, cut);
		const root = vault.getRoot();
		const parent =
			vault.getFolderByPath(parentPath) ??
			Object.assign(Object.create(Object.getPrototypeOf(root) as object) as object, {
				vault, path: parentPath, name: parentPath.slice(parentPath.lastIndexOf('/') + 1), children: [], parent: root,
			});
		const now = Date.now();
		return Object.assign(Object.create(Object.getPrototypeOf(like) as object) as TFile, {
			vault, path, name, basename: name.replace(/\.md$/, ''), extension: 'md', parent, stat: { ctime: now, mtime: now, size: 0 },
		});
	}

	async function run(plugin: TemplaterPlugin, template: TFile, target: TFile, inFolder: string, answers: Readonly<Record<string, string>>): Promise<string> {
		const templater = plugin.templater as Templater | undefined;
		const Own = templater?.functions_generator?.constructor;
		if (templater === undefined || typeof Own !== 'function' || typeof templater.parser?.parse_commands !== 'function') {
			throw unsupported();
		}
		// Our own set of functions, so nothing below changes the Templater the user works with.
		const own = new Own(plugin);
		const moduleOf = (name: string): Module => {
			const found = own.internal_functions?.modules_array?.find((each) => each.name === name);
			if (found === undefined) {
				throw unsupported();
			}
			return found;
		};
		let refused: ApiError | null = null;
		const stop = (error: ApiError): never => {
			// Kept, because a template can catch what is thrown.
			refused ??= error;
			throw error;
		};
		const refuse = (what: string): never =>
			stop(invalid(`This template uses ${what}, which cannot be previewed or undone. Read the template and use create_file instead.`));
		const answerTo = (asked: unknown, choices?: readonly string[]): string => {
			const question = typeof asked === 'string' && asked !== '' ? asked : 'Choose';
			const answer = Object.hasOwn(answers, question) ? answers[question] : undefined;
			if (answer !== undefined && (choices === undefined || choices.includes(answer))) {
				return answer;
			}
			const some = choices?.slice(0, MAX_CHOICES_IN_ERROR);
			return stop(
				invalid(
					`This template asks ${JSON.stringify(question)}. Put the answer in operation.answers under that question` +
						(some === undefined ? '.' : `. It must be one of the choices, of which ${String(some.length)} of ${String(choices?.length)} are listed.`),
					{ field: 'operation.answers', question, ...(some === undefined ? {} : { choices: some }) },
				),
			);
		};
		const replace = (module: Module, name: string, value: unknown): void => {
			// A function that was renamed would run unguarded, so an unknown Templater is refused whole.
			if (typeof module[`generate_${name}`] !== 'function') {
				throw unsupported();
			}
			module[`generate_${name}`] = value;
		};
		for (const [name, functions] of Object.entries(REFUSED)) {
			for (const each of functions) {
				replace(moduleOf(name), each, () => async () => refuse(`tp.${name}.${each}`));
			}
		}
		const system = moduleOf('system');
		replace(system, 'prompt', () => async (question: unknown) => answerTo(question));
		replace(system, 'suggester', () => async (labels: readonly unknown[] | ((item: unknown) => unknown), items: readonly unknown[], _throws: unknown, question: unknown) => {
			const choices = items.map((item, at) => String(typeof labels === 'function' ? labels(item) : labels[at]));
			return items[choices.indexOf(answerTo(question, choices))];
		});
		const file = moduleOf('file');
		const include = (file['generate_include'] as (() => (target: unknown) => Promise<string>) | undefined)?.bind(file);
		replace(file, 'content', async () => '');
		replace(file, 'cursor', () => () => '');
		replace(file, 'include', () => {
			const original = (include as NonNullable<typeof include>)();
			return async (link: unknown) => {
				const path =
					typeof link === 'string'
						? metadataCache.getFirstLinkpathDest(/^\[\[([^#]*)(?:#.*)?\]\]$/.exec(link)?.[1] ?? '', '')?.path
						: (link as TFile | null)?.path;
				// An included note runs as a template too.
				return path !== undefined && isInside(inFolder, path) ? original(link) : refuse('tp.file.include of a note outside the templates folder');
			};
		});

		try {
			await own.init();
			const vaultOnly = readOnly(vault, refuse, { adapter: readOnly(vault.adapter, refuse) });
			const functions = Object.assign(await own.generate_object(templater.create_running_config(template, target, 0)), {
				app: readOnly(app, refuse, { vault: vaultOnly, fileManager: readOnly(app.fileManager, refuse) }),
			});
			// Templater sets this on every run too. `tp.file.include` reads it.
			templater.current_functions_object = functions;
			const text = await templater.parser.parse_commands(await vault.read(template), functions);
			if (refused === null && typeof text === 'string') {
				return text;
			}
		} catch (error: unknown) {
			if (refused === null) {
				throw error;
			}
		} finally {
			await own.teardown();
		}
		throw (refused as ApiError | null) ?? invalid('Templater gave no text for this template.');
	}

	return {
		folder,

		async render(templatePath, path, answers) {
			const plugin = templaterOf(app);
			if (plugin === null) {
				throw unsupported();
			}
			const inFolder = folder();
			if (inFolder === null) {
				throw new ApiError('INTEGRATION_UNAVAILABLE', 'No template folder is set in Templater, so there are no templates to use.', {
					retryable: false,
					recovery: { action: 'ask_user_to_set_templates_folder' },
					details: { feature: 'templates' },
				});
			}
			const template = isInside(inFolder, templatePath) ? vault.getFileByPath(templatePath) : null;
			if (template === null || template.extension !== 'md') {
				throw new ApiError('NOTE_NOT_FOUND', `There is no template at ${templatePath}. Templates are the notes in ${inFolder}.`, {
					retryable: false,
					recovery: { action: 'list_folder', tool: 'list_folder', parameters: { path: inFolder } },
				});
			}
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				return await Promise.race([
					run(plugin, template, noteToBe(path, template), inFolder, answers),
					new Promise<never>((_, reject) => {
						timer = setTimeout(() => reject(invalid('The template did not finish within ten seconds.')), RENDER_LIMIT_MS);
					}),
				]);
			} catch (error: unknown) {
				// Templater's own message can quote anything in the vault, so it stays here.
				throw error instanceof ApiError ? error : invalid('Templater could not run this template. It may expect another path, title, or answer. The user can see why by using it in Obsidian.', undefined, error);
			} finally {
				clearTimeout(timer);
			}
		},
	};
}
