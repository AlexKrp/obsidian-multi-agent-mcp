/** Templater behind `TemplatePort`. It is a program runner, so most of this file is about what it may not do. */

import type { App, TFile } from 'obsidian';

import { byteCostOf } from '../core/search/scan.js';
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
/** Asked in one run. A template that repeats a question until it likes the answer would otherwise freeze Obsidian. */
const MAX_QUESTIONS = 50;
const MAX_CHOICES = 50;
/** For one question, and for one default. */
const MAX_QUESTION_CHARS = 500;
const MAX_QUESTIONS_BYTES = 4_000;
const MAX_TEMPLATES_BYTES = 2_000;
const MAX_SCRIPT_MESSAGE_CHARS = 200;
const MAX_UNASKED = 10;

type Module = Record<string, unknown> & { readonly name?: string };

/** The parts of Templater used here. None is a public API, so `partsOf` checks each one. */
interface Generator {
	readonly internal_functions: { readonly modules_array: readonly Module[] };
	/** The shell commands from Templater's settings. */
	readonly user_functions: { readonly user_system_functions: { plugin: object; generate_object(config: object): Promise<object> } };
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

/** A question the template asked and got no usable answer to. */
interface OpenQuestion {
	readonly question: string;
	/** It has the text of an earlier one. */
	readonly again: boolean;
	readonly fallback: string | undefined;
	readonly choices: readonly string[] | undefined;
	readonly answered: boolean;
}

/** As many of `items`, from the first, as fit. */
function fitting<T>(items: readonly T[], maxBytes: number): readonly T[] {
	let left = maxBytes;
	const end = items.findIndex((item) => (left -= byteCostOf(item) + 1) < 0);
	return end < 0 ? items : items.slice(0, end);
}

/** Everything that is still open, in one refusal, so that one more call can be enough. */
function unanswered(open: readonly OpenQuestion[], unasked: readonly string[], note = ''): ApiError {
	const listed = (maxChoices: number) =>
		open.map(({ question, fallback, choices, answered }) => ({
			question,
			...(fallback === undefined ? {} : fallback.length > MAX_QUESTION_CHARS ? { default_chars: fallback.length } : { default: fallback }),
			...(choices === undefined ? {} : { choices: choices.slice(0, maxChoices) }),
			...(choices === undefined || choices.length <= maxChoices ? {} : { choices_total: choices.length }),
			...(answered ? { not_a_choice: true } : {}),
		}));
	let maxChoices = MAX_CHOICES;
	while (maxChoices > 0 && byteCostOf(listed(maxChoices)) > MAX_QUESTIONS_BYTES) {
		maxChoices = Math.floor(maxChoices / 2);
	}
	const questions = fitting(listed(maxChoices), MAX_QUESTIONS_BYTES);
	return invalid(
		`This template asks something. Answer every question listed, in operation.answers, by its text, and keep the earlier answers.${note}`,
		{
			field: 'operation.answers',
			questions,
			...(questions.length === open.length ? {} : { questions_total: open.length }),
			...(unasked.length === 0 ? {} : { answers_not_asked_for: unasked.slice(0, MAX_UNASKED).map((each) => each.slice(0, MAX_QUESTION_CHARS / 5)) }),
		},
	);
}

/** What a template's script said when it failed: short, and without paths outside the vault. */
function failed(error: unknown): ApiError {
	const { message } = (error ?? {}) as { message?: unknown };
	const said = String(message ?? error)
		.slice(0, MAX_SCRIPT_MESSAGE_CHARS * 10)
		.replace(/(?<![\p{L}\p{N}_.)~-])(?:[\\/][^\\/"'`\n]+)+[\\/][^\\/\s"'`]*/gu, '…')
		.slice(0, MAX_SCRIPT_MESSAGE_CHARS);
	return invalid(`The template failed. It may expect another path, title, or answer. It said: ${JSON.stringify(said)}`, undefined, error);
}

/** `target` without its writing functions. `parts` stand in for the properties of the same name. */
function readOnly<T extends object>(target: T, refuse: (what: string) => unknown, parts: Readonly<Record<string | symbol, unknown>> = {}): T {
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
		window.setTimeout(() => pending.delete(path), HOLD_MS);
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
	function noteToBe<Note extends object>(path: string, like: Note): Note {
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
		return Object.assign(Object.create(Object.getPrototypeOf(like) as object) as Note, {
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
		let reject: (error: ApiError) => void = () => undefined;
		const halted = new Promise<never>((_, no) => {
			reject = no;
		});
		/** Ends the run. The template waits forever, because one that catches an error could go on, or ask forever. */
		const halt = (error: ApiError): Promise<never> => {
			reject(error);
			return new Promise<never>(() => undefined);
		};

		const open: OpenQuestion[] = [];
		const asked = new Set<string>();
		const questions = (list: readonly OpenQuestion[] = open, note?: string): ApiError =>
			unanswered(list, Object.keys(answers).filter((each) => !asked.has(each)), note);
		const refuse = (what: string): Promise<never> =>
			halt(
				open.length > 0
					? // The real answers may lead elsewhere.
						questions(open, ` With made-up answers it went on to use ${what}, which is always refused.`)
					: invalid(`This template uses ${what}, which cannot be previewed or undone. Read the template and use create_file instead.`),
			);
		let asks = 0;
		/** The agent's answer, or a made-up one, so that the template goes on to its next question. The run then ends in a refusal. */
		const answerTo = async (given: unknown, choices?: readonly string[], standard?: unknown): Promise<string> => {
			asks += 1;
			if (asks > MAX_QUESTIONS) {
				const first = open.filter(({ again }) => !again);
				return halt(
					open.length === 0
						? invalid(`This template asks more than ${String(MAX_QUESTIONS)} questions, which is the limit.`)
						: questions(first.length > 0 ? first : open.slice(0, 1), ' It repeats a question until it likes the answer.'),
				);
			}
			const text = typeof given === 'string' && given !== '' ? given.slice(0, MAX_QUESTION_CHARS) : 'Choose';
			// Two questions can have the same text, or none. The second is asked for as "Choose (2)".
			let question = text;
			for (let times = 2; asked.has(question); times += 1) {
				question = `${text} (${String(times)})`;
			}
			asked.add(question);
			const answer = Object.hasOwn(answers, question) ? answers[question] : undefined;
			if (answer !== undefined && (choices === undefined || choices.includes(answer))) {
				return answer;
			}
			const fallback = typeof standard === 'string' && standard !== '' ? standard : undefined;
			open.push({ question, again: question !== text, fallback, choices, answered: answer !== undefined });
			// '1' is valid as text, a number, JSON, and a file name.
			return fallback ?? choices?.[0] ?? '1';
		};
		/** Functions that reach outside Obsidian never see a made-up answer. */
		const held = (functions: object): object =>
			Object.fromEntries(
				Object.entries(functions).map(([name, value]: [string, unknown]) => [
					name,
					typeof value === 'function' ? async (...given: unknown[]): Promise<unknown> => (open.length > 0 ? halt(questions()) : (value as (...all: unknown[]) => unknown)(...given)) : value,
				]),
			);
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
		const shell = own.user_functions?.user_system_functions;
		if (typeof shell?.generate_object !== 'function') {
			throw unsupported();
		}
		// Templater fills in the commands with the plugin's own functions, which are unguarded and read a note that is not there yet.
		shell.plugin = Object.create(plugin, { templater: { value: Object.create(templater, { functions_generator: { value: own } }) as object } }) as object;
		const commandsOf = shell.generate_object.bind(shell);
		shell.generate_object = async (config) => held(await commandsOf(config));
		const system = moduleOf('system');
		replace(system, 'prompt', () => async (question: unknown, standard: unknown) => answerTo(question, undefined, standard));
		replace(system, 'suggester', () => async (labels: readonly unknown[] | ((item: unknown) => unknown), items: readonly unknown[], _throws: unknown, question: unknown) => {
			if (items.length === 0) {
				// Nothing can be chosen, so this is what the user would get by closing the list.
				return null;
			}
			const choices = items.map((item, at) => String(typeof labels === 'function' ? labels(item) : labels[at]));
			return items[choices.indexOf(await answerTo(question, choices))];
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
						: (link as { readonly path?: string } | null)?.path;
				// An included note runs as a template too.
				return path !== undefined && isInside(inFolder, path) ? original(link) : refuse('tp.file.include of a note outside the templates folder');
			};
		});

		const make = async (): Promise<string> => {
			await own.init();
			const vaultOnly = readOnly(vault, refuse, { adapter: readOnly(vault.adapter, refuse) });
			const functions = (await own.generate_object(templater.create_running_config(template, target, 0))) as { web?: object };
			Object.assign(functions, {
				app: readOnly(app, refuse, { vault: vaultOnly, fileManager: readOnly(app.fileManager, refuse) }),
				web: held(functions.web ?? {}),
			});
			// Templater sets this on every run too. `tp.file.include` reads it.
			templater.current_functions_object = functions;
			const text: unknown = await templater.parser.parse_commands(await vault.read(template), functions);
			if (typeof text !== 'string') {
				throw invalid('Templater gave no text for this template.');
			}
			return text;
		};
		const timer = window.setTimeout(
			() => void halt(open.length > 0 ? questions() : invalid('The template did not finish within ten seconds.')),
			RENDER_LIMIT_MS,
		);
		try {
			const text = await Promise.race([make(), halted]);
			if (open.length === 0) {
				return text;
			}
		} catch (error: unknown) {
			if (error instanceof ApiError) {
				throw error;
			}
			if (open.length === 0) {
				throw failed(error);
			}
		} finally {
			window.clearTimeout(timer);
			await own.teardown();
		}
		throw questions();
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
				const all = vault.getMarkdownFiles().map((file) => file.path).filter((each) => isInside(inFolder, each)).sort();
				const templates = fitting(all, MAX_TEMPLATES_BYTES);
				throw new ApiError('NOTE_NOT_FOUND', `There is no template at ${templatePath}. Templates are the notes in ${inFolder}.`, {
					retryable: false,
					recovery: {
						action: 'correct_request_parameters',
						tool: 'plan_changes',
						parameters: { field: 'operation.template', templates, ...(templates.length === all.length ? {} : { templates_total: all.length }) },
					},
				});
			}
			return run(plugin, template, noteToBe(path, template), inFolder, answers);
		},
	};
}
