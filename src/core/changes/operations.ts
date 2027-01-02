/**
 * What an agent may do to a note, as pure functions from the old text to the new.
 *
 * Nothing here reads or writes the vault, so a plan and its result are the same computation.
 */

import { isDeepStrictEqual } from 'node:util';

import { ApiError } from '../../errors.js';
import type { Scope } from '../auth/scopes.js';
import { readHeadings, readProperties, sectionIsCertain, splitFrontMatter } from '../vault/markdown.js';
import { heldName } from '../vault/ports.js';
import { yamlFunctions } from '../vault/yaml.js';

export type Operation =
	| { readonly type: 'create_file'; readonly content: string }
	| { readonly type: 'create_from_template'; readonly template: string; readonly answers?: Readonly<Record<string, string>> | undefined }
	| { readonly type: 'replace_file'; readonly content: string }
	| { readonly type: 'append_to_section'; readonly heading?: readonly string[] | undefined; readonly content: string }
	| { readonly type: 'replace_section'; readonly heading: readonly string[]; readonly content: string }
	| { readonly type: 'insert_before'; readonly heading: readonly string[]; readonly content: string }
	| { readonly type: 'insert_after'; readonly heading: readonly string[]; readonly content: string }
	| { readonly type: 'replace_text'; readonly find: string; readonly replace: string; readonly expected_count: number }
	| { readonly type: 'set_properties'; readonly properties: Readonly<Record<string, unknown>> }
	| { readonly type: 'remove_properties'; readonly names: readonly string[] }
	| { readonly type: 'move_file'; readonly to_path: string }
	| { readonly type: 'delete_file' }
	| { readonly type: 'edit_note'; readonly edits: readonly NoteEdit[] };

export type OperationType = Operation['type'];

/** The scope each operation needs when it is applied. Planning needs only `vault:read`. */
export const OPERATION_SCOPES: Readonly<Record<Exclude<OperationType, 'edit_note'>, Scope>> = Object.freeze({
	create_file: 'vault:create',
	create_from_template: 'vault:create',
	replace_file: 'vault:update',
	append_to_section: 'vault:update',
	replace_section: 'vault:update',
	insert_before: 'vault:update',
	insert_after: 'vault:update',
	replace_text: 'vault:update',
	set_properties: 'metadata:write',
	remove_properties: 'metadata:write',
	move_file: 'vault:update',
	delete_file: 'vault:delete',
});

export function scopesOf(operation: Operation): readonly Scope[] {
	const each = operation.type === 'edit_note' ? operation.edits : [operation];
	return [...new Set(each.map(({ type }) => OPERATION_SCOPES[type]))];
}

/** The operations that change the text of an existing note. */
export type EditOperation = Exclude<Operation, { readonly type: 'create_file' | 'create_from_template' | 'move_file' | 'delete_file' }>;

/** The ones that can be combined. After a whole new text there is nothing to combine. */
export type NoteEdit = Exclude<EditOperation, { readonly type: 'replace_file' | 'edit_note' }>;

const MAX_HEADINGS_IN_ERROR = 50;

export function invalidOperation(message: string, parameters: Readonly<Record<string, unknown>>): ApiError {
	return new ApiError('INVALID_ARGUMENT', message, {
		retryable: false,
		recovery: { action: 'correct_request_parameters', parameters },
	});
}

/** Obsidian strips a byte order mark when it reads, so keeping one here would make the next revision differ. */
export function withoutBom(text: string): string {
	return text.startsWith('\ufeff') ? text.slice(1) : text;
}

/** A text with the line endings a note uses. */
export function inLinesOf(note: string, text: string): string {
	return text.replace(/\r\n|\r|\n/g, note.includes('\r\n') ? '\r\n' : '\n');
}

/** The break before the blank line is never the first half of a Windows line ending. */
const BLANK_LINE_AT_END = /(?:^|\n|\r(?!\n))[ \t]*(?:\r\n|\r|\n)$/;

/** The whole new text of a note. Throws `INVALID_ARGUMENT` when the operation does not fit this text. */
export function editNote(content: string, operation: EditOperation): string {
	const eol = content.includes('\r\n') ? '\r\n' : '\n';
	const lines = (text: string): string => inLinesOf(content, text);
	const block = (text: string): string => lines(text.replace(/(?:\r\n|\r|\n)$/, ''));

	switch (operation.type) {
		case 'replace_file':
			return withoutBom(operation.content);
		case 'append_to_section': {
			const end = operation.heading === undefined ? content.length : sectionOf(content, operation.heading).ownEnd;
			return insertAfterText(content, end, block(operation.content), eol);
		}
		case 'insert_after':
			return insertAfterText(content, sectionOf(content, operation.heading).end, block(operation.content), eol);
		case 'insert_before': {
			const { start } = sectionOf(content, operation.heading);
			const text = block(operation.content);
			// A note that has a blank line above the heading keeps one, unless the new text brings its own.
			const gap = BLANK_LINE_AT_END.test(content.slice(0, start)) && !BLANK_LINE_AT_END.test(text + eol) ? eol : '';
			return content.slice(0, start) + text + eol + gap + content.slice(start);
		}
		case 'replace_section': {
			const { headingEnd, end } = sectionOf(content, operation.heading);
			const text = block(operation.content);
			return content.slice(0, headingEnd) + (text === '' ? '' : eol + text) + content.slice(endOfText(content, end));
		}
		case 'replace_text': {
			const find = lines(operation.find);
			const parts = content.split(find);
			// `| a |` is in `| a | a |` twice, sharing a character. Splitting counts it once, and the wrong one could be replaced.
			const overlaps = parts.length === 2 && content.indexOf(find) !== content.lastIndexOf(find);
			const found = overlaps ? 2 : parts.length - 1;
			if (found !== operation.expected_count) {
				throw invalidOperation(
					`The text occurs ${String(found)} times, not ${String(operation.expected_count)}. Nothing was planned.`,
					{ field: 'operation.expected_count', found },
				);
			}
			return parts.join(lines(operation.replace));
		}
		case 'set_properties':
			return editProperties(content, new Map(Object.entries(operation.properties)), eol);
		case 'remove_properties':
			return editProperties(content, new Map(operation.names.map((name) => [name, undefined])), eol);
		case 'edit_note':
			return operation.edits.reduce((text, edit, index) => {
				try {
					return editNote(text, edit);
				} catch (error: unknown) {
					throw atEdit(error, index);
				}
			}, content);
	}
}

/** The same refusal, pointing at the edit that did not fit. */
function atEdit(error: unknown, index: number): unknown {
	if (!(error instanceof ApiError) || error.recovery === null) {
		return error;
	}
	const { field, ...parameters } = error.recovery.parameters ?? {};
	const at = String(field).replace(/^operation/, `operation.edits[${String(index)}]`);
	return new ApiError(error.code, `Edit ${String(index + 1)} does not fit, so none was made. ${error.message}`, {
		retryable: error.retryable,
		recovery: { ...error.recovery, parameters: { field: at, ...parameters } },
	});
}

interface Section {
	/** Where the heading line starts. */
	readonly start: number;
	/** Where the heading line ends, before its line break. */
	readonly headingEnd: number;
	/** Where the heading's own text ends: at the next heading of any level. */
	readonly ownEnd: number;
	/** Where the whole section ends, subsections included. */
	readonly end: number;
}

/**
 * Find one section by its heading, or by the end of its heading path when the heading alone is ambiguous.
 *
 * `field` is the request field a refusal points at.
 */
export function findSection(content: string, wanted: readonly string[], field: string): Section {
	const headings = readHeadings(content);
	const open: { readonly level: number; readonly text: string }[] = [];
	const paths = headings.map(({ level, text }) => {
		while ((open.at(-1)?.level ?? 0) >= level) {
			open.pop();
		}
		open.push({ level, text });
		return open.map((heading) => heading.text);
	});
	const matches = paths.flatMap((path, index) =>
		path.length >= wanted.length && path.slice(-wanted.length).every((text, at) => text === wanted[at]?.trim())
			? [index]
			: [],
	);
	const index = matches[0];
	const heading = index === undefined ? undefined : headings[index];
	if (index === undefined || heading === undefined || matches.length > 1) {
		throw invalidOperation(
			matches.length > 1
				? `${String(matches.length)} headings match. Name the headings above it too, outermost first.`
				: 'No heading matches. Headings are compared exactly, without the leading hashes.',
			{
				field,
				available_headings: paths.slice(0, MAX_HEADINGS_IN_ERROR),
				headings_not_listed: Math.max(0, paths.length - MAX_HEADINGS_IN_ERROR),
			},
		);
	}
	const after = headings.slice(index + 1);
	const lineBreak = content.slice(heading.offset).search(/[\r\n]/);
	const end = after.find(({ level }) => level <= heading.level)?.offset ?? content.length;
	return {
		start: heading.offset,
		headingEnd: lineBreak < 0 ? content.length : heading.offset + lineBreak,
		ownEnd: after[0]?.offset ?? content.length,
		end,
	};
}

/** A section that is about to be changed, so it is refused when its end is not certain. */
function sectionOf(content: string, wanted: readonly string[]): Section {
	const section = findSection(content, wanted, 'operation.heading');
	if (!sectionIsCertain(content, section.start, section.end)) {
		throw invalidOperation(
			'It is not certain where this section ends: it has an underlined heading, or a heading or code ' +
				'inside a comment, a formula, or code that is not closed. Use replace_text instead.',
			{ field: 'operation.type', use: 'replace_text' },
		);
	}
	return section;
}

/** The end of the last line that holds text before `end`, so blank lines stay below what is added. */
function endOfText(content: string, end: number): number {
	let at = end;
	while (at > 0 && /\s/.test(content.charAt(at - 1))) {
		at -= 1;
	}
	while (at < end && /[ \t]/.test(content.charAt(at))) {
		at += 1;
	}
	return at;
}

function insertAfterText(content: string, end: number, block: string, eol: string): string {
	const at = endOfText(content, end);
	const before = content.slice(0, at);
	return before + (before.trim() === '' ? '' : eol) + block + content.slice(at);
}

const TOP_LEVEL_KEY = /^(?:"([^"]*)"|'([^']*)'|([^\s#'"\-[\]{}&*!|>%@`][^:]*?))[ \t]*:(?=\s|$)/;

/**
 * Change some properties and leave every other byte of the front matter alone.
 *
 * Works on lines rather than rewriting the YAML, which would drop comments and formatting. The result is
 * parsed again and compared, so YAML this simple reading gets wrong is refused instead of damaged.
 */
function editProperties(content: string, sent: ReadonlyMap<string, unknown>, eol: string): string {
	const split = splitFrontMatter(content);
	const { properties, warnings } = readProperties(content);
	// Under the names the note has, so an accent stored in another way does not add a second property.
	const changes = new Map([...sent].map(([name, value]) => [heldName(properties, name) ?? name, value]));
	if (changes.size < sent.size) {
		throw invalidOperation('Two of these names are the same property of this note. Send it once.', { field: 'operation' });
	}

	const blocks: { readonly key: string | null; text: string }[] = [];
	for (const line of split.raw.split(/(?<=\n)/)) {
		const last = blocks.at(-1);
		if (last !== undefined && /^[\s-]/.test(line)) {
			last.text += line;
			continue;
		}
		const match = TOP_LEVEL_KEY.exec(line);
		blocks.push({ key: match?.[1] ?? match?.[2] ?? match?.[3] ?? null, text: line });
	}
	const written = (name: string): string => {
		const value = changes.get(name);
		return value === undefined ? '' : yamlFunctions().stringify({ [name]: value }).replace(/\n/g, eol);
	};
	const present = new Set(blocks.map(({ key }) => key));
	const raw = [
		...blocks.map(({ key, text }) => (key !== null && changes.has(key) ? written(key) + commentsAfter(text) : text)),
		...[...changes.keys()].filter((name) => !present.has(name)).map(written),
	].join('');

	const from = split.present ? (/\r\n|\r|\n/.exec(content)?.[0].length ?? 0) + content.search(/[\r\n]/) : 0;
	const next =
		raw.trim() === ''
			? content.slice(split.bodyOffset)
			: split.present
				? content.slice(0, from) + raw + content.slice(from + split.raw.length)
				: `---${eol}${raw}---${eol}${content}`;

	const expected: Record<string, unknown> = { ...properties, ...Object.fromEntries(changes) };
	for (const [name, value] of changes) {
		if (value === undefined) {
			delete expected[name];
		}
	}
	const check = readProperties(next);
	if (warnings.length > 0 || check.warnings.length > 0 || !isDeepStrictEqual({ ...check.properties }, expected)) {
		throw invalidOperation(
			"This note's properties are not simple enough to change one by one. Use replace_text instead.",
			{ field: 'operation.type', use: 'replace_text' },
		);
	}
	return next;
}

/** The blank lines and comments that follow a property. In a text block they are the property's own text. */
function commentsAfter(block: string): string {
	const [first = '', ...rest] = block.split(/(?<=\n)/);
	if (/[|>][-+\d]*\s*$/.test(first)) {
		return '';
	}
	const kept = rest.length - 1 - rest.findLastIndex((line) => !/^(?:#.*)?$/.test(line.trim()));
	return kept === 0 ? '' : rest.slice(-kept).join('');
}

const CONTEXT_LINES = 3;

export interface NoteDiff {
	readonly text: string;
	readonly additions: number;
	readonly deletions: number;
}

/**
 * A unified diff with one hunk.
 *
 * shortcut: lines are compared in pairs, so far-apart edits get a hunk each only when as many lines were added as
 * removed. Otherwise everything between the first and the last change is one hunk. Use a real line diff if that matters.
 */
export function diffOf(before: string, after: string): NoteDiff {
	const old = before === '' ? [] : before.split(/\r\n|\r|\n/);
	const next = after === '' ? [] : after.split(/\r\n|\r|\n/);
	let head = 0;
	while (head < old.length && head < next.length && old[head] === next[head]) {
		head += 1;
	}
	let tail = 0;
	while (tail < old.length - head && tail < next.length - head && old.at(-1 - tail) === next.at(-1 - tail)) {
		tail += 1;
	}
	const removed = old.slice(head, old.length - tail);
	const added = next.slice(head, next.length - tail);
	if (removed.length === 0 && added.length === 0) {
		return { text: '', additions: 0, deletions: 0 };
	}
	const paired = removed.length === added.length;
	const groups: { from: number; to: number }[] = paired ? [] : [{ from: 0, to: removed.length }];
	let changed = 0;
	for (const [at, line] of paired ? removed.entries() : []) {
		if (line === added[at]) {
			continue;
		}
		changed += 1;
		const last = groups.at(-1);
		if (last !== undefined && at - last.to <= 2 * CONTEXT_LINES) {
			last.to = at + 1;
		} else {
			groups.push({ from: at, to: at + 1 });
		}
	}
	const hunks = groups.map(({ from, to }) => {
		const start = Math.max(0, head + from - CONTEXT_LINES);
		const above = old.slice(start, head + from);
		const below = old.slice(head + to, head + to + CONTEXT_LINES);
		const minus = removed.slice(from, to);
		const plus = paired ? added.slice(from, to) : added;
		const range = (count: number): string => {
			const length = above.length + count + below.length;
			return `${String(length === 0 ? start : start + 1)},${String(length)}`;
		};
		return [
			`@@ -${range(minus.length)} +${range(plus.length)} @@`,
			...above.map((line) => ` ${line}`),
			...(paired
				? minus.flatMap((line, at) => (line === plus[at] ? [` ${line}`] : [`-${line}`, `+${plus[at] ?? ''}`]))
				: [...minus.map((line) => `-${line}`), ...plus.map((line) => `+${line}`)]),
			...below.map((line) => ` ${line}`),
		].join('\n');
	});
	return {
		text: hunks.join('\n'),
		additions: paired ? changed : added.length,
		deletions: paired ? changed : removed.length,
	};
}
