/**
 * Markdown structure, parsed from the bytes a read is returning.
 *
 * ## Why this module exists at all
 *
 * `docs/internal/concurrency.md`, "Snapshot consistency", states the guarantee this file
 * implements:
 *
 * > Content and structure in a single response are derived from the same revision
 * > of the file.
 *
 * A logical note read is two Obsidian calls — `getFileCache()` then `cachedRead()`
 * — and they are **not atomic**. The file can change between them, so a response
 * built from the first as structure and the second as content describes a note
 * that never existed. That is not "slightly stale": an agent that reads a note,
 * derives a section edit from its headings, and writes it back corrupts the note,
 * confidently, because both halves of its input looked internally plausible.
 *
 * So the metadata cache is an **index and a graph store**, never a source of truth
 * for content, and structure is parsed here out of the string a read already
 * holds. Everything this module returns is therefore, by construction, derived
 * from the same bytes — the snapshot cannot fail, because there is nothing to
 * desynchronise.
 *
 * ## Pure, and that is the whole design
 *
 * No `obsidian` import, no filesystem, no vault access, no clock, no module-level
 * mutable state. One string in, one value out. That is what makes the guarantee
 * testable: a torn read cannot even be *expressed* here, so there is nothing to
 * assert about it beyond the fixture that proves structure really is derived from
 * the content rather than from a cache.
 *
 * ## Every offset is relative to the input string
 *
 * Not to the body, not to the frontmatter block. A caller that receives an offset
 * can slice the exact string it passed in, which is the only use there is for the
 * number.
 *
 * ## Two deliberate under-approximations
 *
 * Both are cases where this parser reports less than Obsidian, and both are
 * declared rather than quietly wrong:
 *
 * 1. **ATX headings only.** Setext headings (`Title` under `=====`) are not
 *    extracted. See `readHeadings`.
 * 2. **Inline tags only.** A `tags:` property is a *property*, not an inline tag,
 *    and is reported through `properties`. The two are different surfaces, and a
 *    caller being able to tell them apart is the point.
 * 3. **Links are read separately, by `readOutboundLinks` and `readPropertyLinks`.** They are not part of
 *    `parseNote`, and the reason is about who pays for them: `parseNote` runs on
 *    every note read on this API, including the two that publish no structure, and
 *    a link list is a field none of them return. See the note beside
 *    `ParsedNote`.
 */

import { yamlFunctions } from './yaml.js';

/* ------------------------------------------------------------------------- *
 * Lines
 * ------------------------------------------------------------------------- */

/**
 * One line, with its position.
 *
 * Offsets are **character** indices into the string that was parsed, not byte
 * offsets. A byte offset would mean encoding every prefix, and the only consumer
 * of these numbers is a caller that wants to slice the same JavaScript string
 * back.
 */
export interface MarkdownLine {
	/** The line without its terminator. */
	readonly text: string;
	/** Offset of the first character of the line. */
	readonly start: number;
	/** Offset just past the line terminator, or the end of the string. */
	readonly end: number;
	/** Zero-based line number, as a reader would count them. */
	readonly number: number;
}

const CARRIAGE_RETURN = '\r';
const LINE_FEED = '\n';

/**
 * Split a string into positioned lines.
 *
 * `\r\n`, `\n`, and a lone `\r` all terminate a line. The lone `\r` case is
 * deliberate rather than defensive: a note written on a classic Mac arrives with
 * CR terminators, and treating `\r` as ordinary text would leave a trailing `\r`
 * on every heading's text and make every one of them fail a comparison against a
 * value Obsidian reports.
 *
 * A trailing terminator does not produce a final empty line, so `"a\n"` is one
 * line and `"a\n\n"` is two. That is what a reader counting lines means, and it
 * keeps `line.number` equal to the index a caller would write by hand.
 */
function readLines(content: string): readonly MarkdownLine[] {
	const lines: MarkdownLine[] = [];
	let start = 0;
	let number = 0;

	for (;;) {
		let breakAt = -1;
		for (let index = start; index < content.length; index += 1) {
			const character = content.charAt(index);
			if (character === LINE_FEED || character === CARRIAGE_RETURN) {
				breakAt = index;
				break;
			}
		}

		if (breakAt < 0) {
			if (start < content.length) {
				lines.push({ text: content.slice(start), start, end: content.length, number });
			}
			return lines;
		}

		const isPair =
			content.charAt(breakAt) === CARRIAGE_RETURN && content.charAt(breakAt + 1) === LINE_FEED;
		lines.push({
			text: content.slice(start, breakAt),
			start,
			end: breakAt + (isPair ? 2 : 1),
			number,
		});
		start = breakAt + (isPair ? 2 : 1);
		number += 1;
	}
}

/* ------------------------------------------------------------------------- *
 * Fenced code
 * ------------------------------------------------------------------------- */

/**
 * A fence delimiter: three or more backticks or tildes, indented by at most three
 * spaces, exactly as CommonMark defines one.
 */
const FENCE_DELIMITER = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** A fence opened on the line of a list item, as in "- ```bash". Its closing fence is indented with the item. */
const LIST_FENCE = /^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)+(?:\[.\][ \t]+)?(`{3,}|~{3,})(.*)$/;

/**
 * An inline code span, stripped before tags are looked for.
 *
 * Deliberately simple: `` `…` `` with no newline and no embedded backtick. It is
 * only used to *remove* code from a line, so an under-approximation costs a false
 * positive on an exotic span and never a false negative on a real tag.
 */
const INLINE_CODE = /`[^`\n]*`/g;

/** An open fence: the delimiter character and how many of them there were. */
interface Fence {
	readonly marker: string;
	readonly length: number;
	/** Whatever followed the delimiter run on the opening line. */
	readonly rest: string;
	readonly inList: boolean;
}

/**
 * Classify a line as a fence delimiter, or as prose.
 *
 * A backtick run cannot open a fence whose info string contains a backtick, which
 * is CommonMark's rule and the reason ```` ```js`x` ```` is not a fence. Returns
 * `null` for prose.
 */
function fenceAt(text: string): Fence | null {
	const plain = FENCE_DELIMITER.exec(text);
	const match = plain ?? LIST_FENCE.exec(text);
	const run = match?.[1];
	if (match === null || run === undefined) {
		return null;
	}
	const rest = match[2] ?? '';
	if (run.startsWith('`') && rest.includes('`')) {
		return null;
	}
	return { marker: run.charAt(0), length: run.length, rest, inList: plain === null };
}

/**
 * Whether a line closes an open fence.
 *
 * Same character, at least as long, and nothing after the run. Getting the last
 * part wrong in the permissive direction swallows the rest of a note into a code
 * block, which is a far worse answer than missing one heading.
 */
function closesFence(text: string, open: Fence): boolean {
	const candidate = fenceAt(open.inList ? text.trimStart() : text);
	if (candidate === null) {
		return false;
	}
	return (
		!candidate.inList &&
		candidate.marker === open.marker &&
		candidate.length >= open.length &&
		candidate.rest.trim().length === 0
	);
}

/**
 * Mark every line that belongs to a fenced code block, delimiter lines included.
 *
 * Marking the delimiter lines too matters for tags: ```` ```#notatag`` ```` is a
 * fence with an info string, and Obsidian does not index a tag inside one.
 */
function codeLineMask(lines: readonly MarkdownLine[]): readonly boolean[] {
	const mask: boolean[] = lines.map(() => false);
	let open: Fence | null = null;

	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index];
		if (line === undefined) {
			continue;
		}

		if (open !== null) {
			mask[index] = true;
			if (closesFence(line.text, open)) {
				open = null;
			}
			continue;
		}

		const fence = fenceAt(line.text);
		if (fence !== null) {
			mask[index] = true;
			open = fence;
		}
	}

	return mask;
}

/* ------------------------------------------------------------------------- *
 * Frontmatter
 * ------------------------------------------------------------------------- */

/** The delimiter that opens and closes a properties block. */
export const FRONT_MATTER_FENCE = '---';

/** A byte-order mark: an encoding artefact, not content. */
const BYTE_ORDER_MARK = '\ufeff';

/**
 * The closing fence: the whole line, optionally followed by spaces or tabs.
 *
 * Leading whitespace is **not** accepted, and that is what makes a `---` inside a
 * YAML block scalar safe — a block scalar's content is indented, so
 *
 * ```yaml
 * note: |
 *   ---
 *   inner
 * ```
 *
 * cannot terminate the block. One decision removes the realistic way a `---` in
 * the properties area ends a block early.
 *
 * The alternative delimiter `...` is not accepted. YAML allows it and Obsidian's
 * behaviour with it is not documented anywhere this project can check, so
 * accepting it would be a prediction presented as a rule.
 */
const CLOSING_FENCE = /^---[ \t]*$/;

/**
 * Why a properties block could not be used as written.
 *
 * A closed union, for the same reason `PathRejectionReason` is one in
 * `src/core/vault/paths.ts`: an agent branches on the cause without parsing a
 * message, and nothing can invent a fourth cause at a call site.
 */
export type FrontMatterWarning = 'unterminated' | 'not_a_mapping' | 'unparseable';

/**
 * The properties block, separated from the body.
 *
 * `raw` is the YAML text between the fences, unchanged, so a caller that wants to
 * show an agent the offending text has it without re-reading the file.
 */
export interface FrontMatterSplit {
	/** Whether a complete `---`…`---` block opened on the first line. */
	readonly present: boolean;
	/** The YAML text between the fences. Empty when `present` is false. */
	readonly raw: string;
	/** Everything after the closing fence, or the whole input when absent. */
	readonly body: string;
	/**
	 * Offset of `body` within the input string. Zero when there is no block, which
	 * is what lets a scanner over the body report offsets in the input's own terms
	 * without special-casing the common case.
	 */
	readonly bodyOffset: number;
	/**
	 * Set when a block *started* and could not be completed — the one case where the
	 * input is not simply "a note with no properties".
	 */
	readonly warning: FrontMatterWarning | null;
}

const NO_FRONT_MATTER: FrontMatterSplit = Object.freeze({
	present: false,
	raw: '',
	body: '',
	bodyOffset: 0,
	warning: null,
});

/**
 * Separate a properties block from the body.
 *
 * The rules, in order:
 *
 * 1. The opening fence must be on the **first line**. A leading byte-order mark is
 *    tolerated there and nowhere else, because it is an encoding artefact and the
 *    revision hash was taken over the original bytes — parsing is forgiving where
 *    hashing must not be. A `---` on any later line is a thematic break, which is
 *    what makes a body containing `---`, inside a code block or not, impossible to
 *    mistake for frontmatter.
 * 2. The closing fence is the first later line that is exactly `---` and is not
 *    itself inside a fenced code block. Fence tracking runs *over the candidate
 *    block*, so a properties value containing a fenced example cannot close it.
 *
 * An opening fence with no closing fence yields `present: false`, the whole input
 * as the body, and warning `unterminated`. Treating it as a block would silently
 * drop half the note; treating it as a clean note would hide that the author
 * probably meant to write one.
 */
export function splitFrontMatter(content: string): FrontMatterSplit {
	const lines = readLines(content);
	const first = lines[0];

	if (first === undefined || !isOpeningFence(first.text)) {
		return { ...NO_FRONT_MATTER, body: content, bodyOffset: 0, warning: null };
	}

	let closing = -1;
	let open: Fence | null = null;

	for (let index = 1; index < lines.length; index += 1) {
		const line = lines[index];
		if (line === undefined) {
			continue;
		}

		if (open !== null) {
			if (closesFence(line.text, open)) {
				open = null;
			}
			continue;
		}

		if (CLOSING_FENCE.test(line.text)) {
			closing = index;
			break;
		}

		const fence = fenceAt(line.text);
		if (fence !== null) {
			open = fence;
		}
	}

	const closingLine = closing < 0 ? undefined : lines[closing];
	if (closingLine === undefined) {
		return { ...NO_FRONT_MATTER, body: content, bodyOffset: 0, warning: 'unterminated' };
	}

	return {
		present: true,
		raw: content.slice(first.end, closingLine.start),
		body: content.slice(closingLine.end),
		bodyOffset: closingLine.end,
		warning: null,
	};
}

/** The first line is the opening fence, optionally behind a byte-order mark. */
function isOpeningFence(text: string): boolean {
	return text === FRONT_MATTER_FENCE || text === `${BYTE_ORDER_MARK}${FRONT_MATTER_FENCE}`;
}

/* ------------------------------------------------------------------------- *
 * Line numbering
 * ------------------------------------------------------------------------- */

/**
 * The number of lines a byte offset sits below the start of the note.
 *
 * `offset` and `line` have to agree about what they count. `offset` is measured from the
 * start of the file, and a `line` counted from the start of the body would make the pair
 * disagree for every note with properties: `line: 0` would sit at the first line after
 * the frontmatter block while `offset` pointed into it.
 *
 * That pairing is what a caller uses to quote a range back to an agent, so a mismatch
 * produces a plausible-looking edit against the wrong lines — mislocation rather than an
 * omission, which is the direction this module refuses to err in.
 *
 * Counted from the same bytes the offset is measured in, so the two cannot drift.
 */
function lineShiftOf(content: string, bodyOffset: number): number {
	if (bodyOffset <= 0) {
		return 0;
	}
	const before = content.slice(0, bodyOffset);
	let lines = 0;
	for (let index = 0; index < before.length; index += 1) {
		if (before.charCodeAt(index) === 0x0a) {
			lines += 1;
		}
	}
	return lines;
}

/* ------------------------------------------------------------------------- *
 * Properties
 * ------------------------------------------------------------------------- */

/** An empty property map, shared so a note with no properties costs nothing. */
const NO_PROPERTIES: Readonly<Record<string, unknown>> = Object.freeze({});

/**
 * A top-level `key: value` pair recoverable without a YAML parser.
 *
 * Anchored at column zero, because that is the only level a scalar pair can be
 * read at without knowing the block's real structure — and guessing inside a
 * nested mapping is exactly how a salvage becomes a wrong answer.
 */
const SALVAGE_PAIR = /^([A-Za-z0-9_][A-Za-z0-9_. -]*):[ \t]*(\S.*)$/;

/** A quoted scalar, unwrapped. */
const QUOTED_SCALAR = /^(['"])(.*)\1$/s;

/**
 * Value shapes a salvage refuses, because reading them as a scalar would be a lie.
 *
 * A nested mapping, a sequence, a block scalar, a flow collection, a comment, and
 * the empty value are all structurally different from the string a real parse
 * returns. Skipping them leaves an omission, which the warning already declares;
 * inventing one would leave a *wrong value* the warning does not cover.
 */
const NOT_A_PLAIN_SCALAR = /^(?:\||>|\{|\[|-|#|&|\*|!)/;

/**
 * The properties of one note.
 *
 * Values are `unknown` and must be narrowed at the boundary. That is not
 * timidity: `CachedMetadata.frontmatter` is declared `Record<string, any>` in
 * `obsidian.d.ts`, so an optimistic type here would be a claim about a third
 * party's index with nothing behind it. `propertyString`, `propertyNumber`,
 * `propertyBoolean`, and `propertyStringList` in `src/core/vault/ports.ts` are
 * the boundary, and they serve the cached form too — the two sources converge on
 * the same `unknown` values and therefore on the same narrowers.
 */
export interface PropertiesResult {
	readonly present: boolean;
	readonly properties: Readonly<Record<string, unknown>>;
	readonly warnings: readonly FrontMatterWarning[];
}

/** Digits, an `e`, and digits, as a value on its own. */
const HASH_LIKE = /(^|[\s,[{])(\d+e\d+)(?=[\s,\]}]|$)/gim;
/** A character for private use. After a number it makes text of it, and it is allowed anywhere, also in quotes and text blocks. */
const MARK = '\uE000';

/**
 * Obsidian's reading, with two exceptions:
 *
 * - Digits, an `e`, and digits stay text. They are far more often a commit hash than a number, and `85310e5` as 8531000000 is lost.
 * - A `!!set` and an `!!omap` become plain values, because JSON would show both as empty.
 */
function loadYaml(raw: string): unknown {
	const { parse } = yamlFunctions();
	const loaded = parse(raw);
	const marked = raw.replace(HASH_LIKE, `$1$2${MARK}`);
	return plain(loaded, marked === raw ? loaded : parse(marked));
}

/** `value` as plain data, taking from `marked`, the same data read with marked hashes, only the text that replaces a number. */
function plain(value: unknown, marked: unknown): unknown {
	if (typeof value === 'number' && typeof marked === 'string') {
		return marked.replace(MARK, '');
	}
	if (value instanceof Set) {
		return Object.fromEntries([...value].map((key) => [String(key), null]));
	}
	if (value instanceof Map) {
		return [...value].map(([key, item]) => ({ [String(key)]: item as unknown }));
	}
	if (Array.isArray(value)) {
		const other: readonly unknown[] = Array.isArray(marked) ? marked : [];
		return value.map((item, index) => plain(item, other[index]));
	}
	if (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
		const other = (marked ?? {}) as Readonly<Record<string, unknown>>;
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item, other[key])]));
	}
	return value;
}

/**
 * Parse the properties of a note.
 *
 * ## Malformed YAML yields properties *and* a warning
 *
 * It never throws. A note whose frontmatter is broken is a real note a real agent
 * is trying to read, and a parser that raised would answer `INTERNAL_ERROR` for
 * user content — the exact "raw failure instead of a typed answer" defect the
 * reference project shipped in four places.
 *
 * So a block the parser rejects falls back to reading the top-level scalar pairs
 * out of it by hand, and the returned warning says exactly what happened. The
 * agent gets the properties that were readable, a declared reason, and the
 * ability to decide for itself. Discarding the whole block would be the opposite
 * trade: correct, and useless.
 *
 * ## A block that is not a mapping
 *
 * `---\n- one\n- two\n---` is valid YAML and not properties. It yields an empty
 * map and warning `not_a_mapping` rather than the list, because every consumer of
 * `properties` in this API is a key lookup.
 *
 * ## Every error of the parser is caught
 *
 * Obsidian's parser throws its own class for bad syntax, which cannot be imported, and a
 * `ReferenceError` for an alias with nothing behind it. Both mean bad content.
 */
export function readProperties(content: string): PropertiesResult {
	const split = splitFrontMatter(content);
	if (!split.present) {
		return {
			present: false,
			properties: NO_PROPERTIES,
			warnings: split.warning === null ? [] : [split.warning],
		};
	}

	yamlFunctions(); // Fails here when it was never set, rather than below as if the note were broken.
	let loaded: unknown;
	try {
		loaded = loadYaml(split.raw);
	} catch {
		return {
			present: true,
			properties: salvageScalars(split.raw),
			warnings: ['unparseable'],
		};
	}

	if (loaded === undefined || loaded === null) {
		return { present: true, properties: NO_PROPERTIES, warnings: [] };
	}

	if (typeof loaded !== 'object' || Array.isArray(loaded)) {
		return { present: true, properties: NO_PROPERTIES, warnings: ['not_a_mapping'] };
	}

	// Such as the bytes of a `!!binary`, which are not a property bag.
	const prototype: unknown = Object.getPrototypeOf(loaded);
	if (prototype !== Object.prototype && prototype !== null) {
		return { present: true, properties: NO_PROPERTIES, warnings: ['not_a_mapping'] };
	}

	return {
		present: true,
		properties: Object.freeze({ ...(loaded as Record<string, unknown>) }),
		warnings: [],
	};
}

/**
 * Read the top-level scalar pairs out of a block that is not valid YAML.
 *
 * Deliberately a *subset*: only column-zero `key: value` lines whose value is a
 * plain or quoted scalar. Everything else is skipped rather than guessed, and the
 * caller is told the block was unparseable, so a partial read is never mistaken
 * for a complete one.
 */
function salvageScalars(raw: string): Readonly<Record<string, unknown>> {
	const salvaged: Record<string, unknown> = {};

	for (const line of raw.split(/\r\n|\r|\n/)) {
		if (line.length === 0 || line.startsWith(' ') || line.startsWith('\t')) {
			continue;
		}
		const pair = SALVAGE_PAIR.exec(line);
		const key = pair?.[1];
		const value = pair?.[2];
		if (key === undefined || value === undefined) {
			continue;
		}

		const trimmed = value.trim();
		if (trimmed.length === 0 || NOT_A_PLAIN_SCALAR.test(trimmed)) {
			continue;
		}

		const quoted = QUOTED_SCALAR.exec(trimmed);
		const unquoted = (quoted?.[2] ?? trimmed).replace(/\s+#.*$/, '').trim();

		// A later duplicate wins, which is what a YAML parser does and what a note
		// with two `status:` lines expects.
		salvaged[key] = unquoted;
	}

	return Object.freeze(salvaged);
}

/* ------------------------------------------------------------------------- *
 * Headings
 * ------------------------------------------------------------------------- */

/**
 * One ATX heading, with the position it occupies.
 *
 * `level` is 1 to 6. `offset` points at the first `#`, so a caller can quote the
 * heading line by slicing the input it passed in.
 */
export interface MarkdownHeading {
	readonly level: number;
	/** Heading text: no hashes, no separating spaces, no closing run. */
	readonly text: string;
	/** Offset of the first `#`. */
	readonly offset: number;
	/** Zero-based line number. */
	readonly line: number;
}

const NO_HEADINGS: readonly MarkdownHeading[] = Object.freeze([]);

/**
 * An ATX heading: up to three spaces of indent, one to six hashes, then either
 * end-of-line or at least one space or tab.
 *
 * The mandatory space is what keeps `#hashtag` and `#123` out of the heading list,
 * and the `{1,6}` bound anchored with `$` is what keeps `####### seven` out too —
 * a seven-hash run is a paragraph in CommonMark, and Obsidian agrees.
 */
const ATX_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;

/** A closing run of hashes, which CommonMark strips from the heading text. */
const CLOSING_HASHES = /[ \t]+#+[ \t]*$/;

/**
 * Extract ATX headings in document order, at offsets within the whole input.
 *
 * ## Setext headings are not extracted
 *
 * `Title` underlined with `=====` is a valid Markdown heading and is **not**
 * reported. Obsidian reports it, so a note using the form comes back with fewer
 * headings than the editor shows.
 *
 * That is the accepted direction of the error. A context response or a section
 * edit derived from these headings treats an absent heading as "this section is
 * not addressable by heading", and asks `sectionIsCertain` before it trusts where one ends, whereas a
 * *mislocated* heading would point an edit at the wrong place — the failure mode
 * that corrupts a note. Under-reporting is recorded here rather than fixed later
 * by guessing; if it ever matters it needs a real block-structure pass, not a
 * second regex. Indented code blocks are not recognised either, for the same
 * reason, and for the same reason fenced ones are.
 */
export function readHeadings(content: string): readonly MarkdownHeading[] {
	const { body, bodyOffset } = splitFrontMatter(content);
	const lines = readLines(body);
	const mask = codeLineMask(lines);
	const shift = lineShiftOf(content, bodyOffset);
	const headings: MarkdownHeading[] = [];

	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index];
		if (line === undefined || mask[index] === true) {
			continue;
		}

		const match = ATX_HEADING.exec(line.text);
		const hashes = match?.[1];
		if (match === null || hashes === undefined) {
			continue;
		}

		headings.push({
			level: hashes.length,
			text: (match[2] ?? '').replace(CLOSING_HASHES, '').trim(),
			offset: bodyOffset + line.start,
			line: shift + line.number,
		});
	}

	return headings.length === 0 ? NO_HEADINGS : Object.freeze(headings);
}

/** A line of `=` or `-` that turns the paragraph above it into a heading. */
const SETEXT_UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;

/** Lines that cannot be such a paragraph: blank, a list item, a quote, a heading, or a table row. */
const NOT_A_PARAGRAPH = /^\s*(?:$|[-*+][ \t]|\d{1,9}[.)][ \t]|>|#{1,6}[ \t]|\|)/;

/** What can hide a heading without being code: a comment, a formula, or an element that holds plain text. */
const HIDING_MARK = /<!--|-->|%%|\$\$|<\/?(?:pre|script|style|textarea)\b/gi;

/** A line that starts with an HTML tag. Everything down to the next blank line is HTML, not Markdown. */
const HTML_LINE = /^ {0,3}<\/?[a-z][a-z0-9-]*(?:\s|\/?>|$)/i;

/**
 * Whether `readHeadings` can be trusted about a section from `start` to `end`, which are its offsets.
 *
 * Missing a heading is harmless to a reader, and deletes text for an edit that replaces "everything
 * up to the next heading". So this says no whenever this simple reading could be wrong, and an
 * agent then names the exact text instead.
 */
export function sectionIsCertain(content: string, start: number, end: number): boolean {
	const { body, bodyOffset } = splitFrontMatter(content);
	let fence: Fence | null = null;
	/** The mark that ends what is hiding headings now. */
	let hiddenUntil: string | null = null;
	let html = false;
	let previous = '';

	for (const line of readLines(body)) {
		const offset = bodyOffset + line.start;
		if (offset > end) {
			break;
		}
		if (fence !== null) {
			if (fence.inList && /^\S/.test(line.text)) {
				return false;
			}
			if (closesFence(line.text, fence)) {
				fence = null;
			}
			previous = '';
			continue;
		}
		fence = fenceAt(line.text);
		if ((hiddenUntil !== null || html) && (fence !== null || ATX_HEADING.test(line.text))) {
			return false;
		}
		if (offset > start && offset < end && SETEXT_UNDERLINE.test(line.text) && !NOT_A_PARAGRAPH.test(previous)) {
			return false;
		}
		if (fence === null) {
			for (const [mark] of line.text.replace(INLINE_CODE, '').matchAll(HIDING_MARK)) {
				const found = mark.toLowerCase();
				if (hiddenUntil === null) {
					hiddenUntil = found === '-->' || found.startsWith('</') ? null : found === '<!--' ? '-->' : found.replace(/^</, '</');
				} else if (found === hiddenUntil) {
					hiddenUntil = null;
				}
			}
			html = line.text.trim() !== '' && (html || HTML_LINE.test(line.text));
		}
		previous = line.text;
	}
	return fence === null;
}

/* ------------------------------------------------------------------------- *
 * Inline tags
 * ------------------------------------------------------------------------- */

/**
 * One inline `#tag` occurrence.
 *
 * `tag` keeps the leading `#`, because that is the source spelling and
 * `TagCache.tag` keeps it too — so a parsed tag and a cached tag are directly
 * comparable without one of them being rewritten. `name` is the same tag without
 * the `#`, which is the form docs/internal/api-contract.md's `/v1/note` example shows; the
 * response layer maps through it, and the divergence is recorded rather than
 * silently reconciled here.
 */
export interface InlineTag {
	readonly tag: string;
	readonly name: string;
	/** Offset of the leading `#`. */
	readonly offset: number;
	/** Zero-based line number. */
	readonly line: number;
}

const NO_TAGS: readonly InlineTag[] = Object.freeze([]);

/**
 * A tag occurrence, with the boundary Obsidian requires before a `#` counts.
 *
 * The leading group must be the start of the line or a character that is not a
 * letter, digit, `_`, `-`, or `/`, so `word#tag` is not a tag but `**#tag**` is.
 * The body is letters, digits, `_`, `-`, and `/`, which is the set Obsidian
 * accepts: no spaces, so a tag cannot run away across a sentence, and no Markdown
 * punctuation that would make the match swallow syntax.
 *
 * Unicode-aware, because a vault in Hebrew, Japanese, or Greek must not need a
 * different parser to find its own tags.
 */
const INLINE_TAG = /(^|[^\p{L}\p{N}_/-])#([\p{L}\p{N}_/-]+)/gu;

/** A tag with at least one non-numeric character, which Obsidian requires. */
const HAS_NON_NUMERIC = /\D/u;

/**
 * Extract inline tags in document order, at offsets within the whole input.
 *
 * ## What is deliberately not a tag
 *
 * - **A `tags:` property.** That is a property, and it is in `properties`. It is
 *   not duplicated here, so a caller can tell "this note declares the tag" from
 *   "this note mentions the tag".
 * - **A tag inside a fenced code block or an inline code span.** Obsidian indexes
 *   neither, and an agent pasting a `#hashtag` example into a note does not want
 *   that note tagged with it. The properties block is excluded for free, because
 *   this runs over the body.
 * - **`#123`.** Obsidian requires at least one non-numeric character, which keeps
 *   an issue reference from silently becoming a tag.
 * - **A leading or trailing `/`.** `#/foo` and `#foo/` are dropped rather than
 *   normalised, because which of them Obsidian would accept is not documented
 *   anywhere this project can check.
 */
export function readInlineTags(content: string): readonly InlineTag[] {
	const { body, bodyOffset } = splitFrontMatter(content);
	const lines = readLines(body);
	const mask = codeLineMask(lines);
	const shift = lineShiftOf(content, bodyOffset);
	const tags: InlineTag[] = [];

	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index];
		if (line === undefined || mask[index] === true) {
			continue;
		}

		// Inline code is blanked out rather than skipped, so the offsets of the real
		// tags stay correct without a second index to reconstruct. Blanking keeps
		// every offset identical to the original line, which is the whole trick.
		const searchable = line.text.replace(INLINE_CODE, (span) => ' '.repeat(span.length));

		for (const match of searchable.matchAll(INLINE_TAG)) {
			const name = match[2];
			const at = match.index;
			if (name === undefined || at < 0) {
				continue;
			}
			if (!HAS_NON_NUMERIC.test(name) || name.startsWith('/') || name.endsWith('/')) {
				continue;
			}
			tags.push({
				tag: `#${name}`,
				name,
				// `match.index` is relative to the *line*, so the line's own start has
				// to be added. Without it every tag below the first line reported an
				// offset into an earlier line — a mislocated pointer rather than a
				// missing one, which is the direction this module refuses to err in.
				offset: bodyOffset + line.start + at + (match[1]?.length ?? 0),
				line: shift + line.number,
			});
		}
	}

	return tags.length === 0 ? NO_TAGS : Object.freeze(tags);
}

/* ------------------------------------------------------------------------- *
 * Outbound links
 * ------------------------------------------------------------------------- */

/**
 * Which syntax the note used to write the link.
 *
 * Two values rather than one because they are different surfaces that happen to
 * share an answer. A wikilink is Obsidian's own and resolves through its resolver;
 * a markdown link is CommonMark and may point outside the vault entirely, which is
 * why `readOutboundLinks` refuses some of them rather than reporting a target that
 * can never resolve.
 */
export type OutboundLinkSyntax = 'wikilink' | 'markdown';

/**
 * One link the note writes, as the note wrote it.
 *
 * Nothing here is resolved. `target` is the spelling in the file — no case folding,
 * no extension added, no path rewritten — because resolution is a **vault-wide**
 * question answered by `StructureReader.resolveLink(linkpath, sourcePath)` in
 * `src/core/vault/ports.ts`, and that call is *relative to the file the link
 * appears in*: `[[Beta]]` written in `Notes/` and at the root can name two different
 * notes. Normalising the target here would invent a divergence from the note the
 * user wrote and answer the easy half of a question whose hard half lives elsewhere.
 *
 * The `target` is the part **before** any `#fragment`, because that is what the
 * resolver takes: `[[Beta#Heading]]` and `[[Beta]]` name the same note, and a target
 * carrying the fragment would resolve to nothing.
 */
export interface OutboundLink {
	/** The destination as written: no brackets, no alias, no fragment. */
	readonly target: string;
	/** What Obsidian looks up: `target` with plain spaces, and with the percent-encoding of a markdown link decoded. */
	readonly linkpath: string;
	/**
	 * The text after `#`, or `null` when the link carried none.
	 *
	 * Never split into a heading and a block reference here. `^block` is part of the
	 * fragment, and a caller asking "which block" is asking about the note's content,
	 * which this layer does not read.
	 */
	readonly fragment: string | null;
	/**
	 * What a reader sees: the alias when the link carried one, otherwise the target.
	 *
	 * For a markdown link this is the link text, which is the same concept — the
	 * string the note displays in place of the destination.
	 */
	readonly text: string;
	/** Whether the link carried an explicit `|alias`. */
	readonly aliased: boolean;
	/** Whether it was written as an embed: `![[…]]` or `![alt](…)`. */
	readonly embed: boolean;
	readonly syntax: OutboundLinkSyntax;
	/** Offset of the first character of the link, `!` included for an embed. */
	readonly offset: number;
	/** Zero-based line number, counted from the start of the note. */
	readonly line: number;
}

const NO_LINKS: readonly OutboundLink[] = Object.freeze([]);

/**
 * `[[target]]`, optionally preceded by the embed `!`.
 *
 * Group 1 is the `!`, group 2 everything between the brackets. `[^\]\n]` rather than
 * `[^]]` for the same reason `readInlineTags` spells its class out: the close
 * bracket must not be consumable, and a class containing `]` has to escape it.
 *
 * **The closing `]]` must be on the same line**, which falls out of excluding `\n`
 * from the body. An `[[` with no `]]` on its line is a typo, and reporting it would
 * send an agent after a note that does not exist — worse, it would let one unclosed
 * bracket on line 3 swallow a well-formed link on line 5 and misreport *that* one.
 */
const WIKILINK = /(!?)\[\[([^\]\n]+)\]\]/g;

/**
 * `[text](destination)`, optionally preceded by the embed `!`.
 *
 * `[^\]\n]*` for the text and `[^\n)]*` for the destination: no nested brackets and
 * no closing parenthesis. Both are deliberate under-approximations in the safe
 * direction — a link with brackets in its text is missed rather than misparsed, and a
 * note that documents its own exotic Markdown is rare enough that guessing would
 * cost more than it saves.
 */
const MARKDOWN_LINK = /(!?)\[([^\]\n]*)\]\(([^\n)]*)\)/g;

/** A destination whose first component is a URI scheme: `https:`, `mailto:`, `obsidian:`. */
const URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/** A trailing `"title"` or `'title'`, which CommonMark allows after a destination. */
const LINK_TITLE = /\s+(?:"[^"]*"|'[^']*')$/;

/** A destination wrapped in angle brackets, which is how a path with spaces is written. */
const ANGLE_BRACKETED = /^<([^<>]*)>$/;

/**
 * Extract outbound links in document order, at offsets within the whole input.
 *
 * ## What is deliberately not a link
 *
 * - **A link inside a fenced code block or an inline code span.** Obsidian indexes
 *   neither, and the fence mask and `INLINE_CODE` blanking that `readInlineTags`
 *   already uses are reused here rather than reimplemented. A note that documents
 *   `[[wikilink]]` syntax in a code block is not linked to a note called
 *   "wikilink", and an agent that believed it would go looking for one.
 * - **A link in the properties block.** `readPropertyLinks` reads those, because there
 *   only a value that is a link as a whole counts.
 * - **An unclosed `[[`.** Half a link is a typo, and the same-line rule above is
 *   what stops one from swallowing a later line's `]]`.
 * - **A destination outside the vault.** `[docs](https://example.com)` is a link the
 *   note makes, and it is a *hyperlink*, not a vault reference: there is no note it
 *   could resolve to, so reporting it in a list of unresolved vault links would be
 *   inventing a broken reference. Same for a protocol-relative `//host/path` and for
 *   a bare `#fragment`, which points inside the note that wrote it. Dropped, with
 *   the destination preserved in the note itself.
 * - **`[[#Heading]]`.** A fragment with no target before it names something in the
 *   same note, so it is not an *outbound* link either.
 *
 * ## What is deliberately *not* decided here
 *
 * Whether an embed names a note is not this layer's question. `![[diagram.png]]` is
 * a link the note makes and is reported as one; whether it resolves is
 * `resolveLink`'s answer, and dropping it would hide a reference the note contains.
 *
 * Ordering is by `offset`, so two links on one line come back in the order they are
 * written regardless of which syntax matched first.
 */
export function readOutboundLinks(content: string): readonly OutboundLink[] {
	const { body, bodyOffset } = splitFrontMatter(content);
	const lines = readLines(body);
	const mask = codeLineMask(lines);
	const shift = lineShiftOf(content, bodyOffset);
	const found: OutboundLink[] = [];

	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index];
		if (line === undefined || mask[index] === true) {
			continue;
		}

		// Inline code blanked out rather than skipped, for the reason `readInlineTags`
		// gives: blanking preserves every offset, and a second index would have to be
		// reconstructed to put them back.
		const searchable = line.text.replace(INLINE_CODE, (span) => ' '.repeat(span.length));
		const base = bodyOffset + line.start;
		const number = shift + line.number;

		for (const match of searchable.matchAll(WIKILINK)) {
			const inner = match[2];
			const at = match.index;
			if (inner === undefined || at < 0) {
				continue;
			}
			const link = wikilinkAt(inner, match[1] === '!', base + at, number);
			if (link !== null) {
				found.push(link);
			}
		}

		for (const match of searchable.matchAll(MARKDOWN_LINK)) {
			const label = match[2];
			const destination = match[3];
			const at = match.index;
			if (label === undefined || destination === undefined || at < 0) {
				continue;
			}
			const target = markdownTargetOf(destination);
			// Obsidian counts no link in the text when the destination cannot be decoded.
			if (target === null || target.linkpath === null) {
				continue;
			}
			found.push(
				Object.freeze({
					target: target.target,
					linkpath: target.linkpath,
					fragment: target.fragment,
					text: label.trim(),
					aliased: false,
					embed: match[1] === '!',
					syntax: 'markdown' as const,
					offset: base + at,
					line: number,
				}),
			);
		}
	}

	if (found.length === 0) {
		return NO_LINKS;
	}
	return Object.freeze(found.sort((left, right) => left.offset - right.offset));
}

/** Obsidian looks a no-break space up as a plain one. */
const NO_BREAK_SPACES = /\u00a0/g;

/** A property value that is one wikilink as a whole. An embed is none. */
const WHOLE_WIKILINK = /^\[\[([^\]\n]+)\]\]$/;

/** A property value that is one markdown link as a whole. */
const WHOLE_MARKDOWN_LINK = /^\[[^\]\n]*\]\(([^\n)]*)\)$/;

/**
 * The links in a note's properties, in the order of the note.
 *
 * As Obsidian counts them: a value, however deeply nested, that is a link as a whole. Broken YAML has none,
 * although `properties` then still holds what could be salvaged. `task e2e:check` compares this with Obsidian's index.
 */
export function readPropertyLinks(
	parsed: Pick<ParsedNote, 'properties' | 'warnings'>,
): readonly Pick<OutboundLink, 'target' | 'linkpath'>[] {
	return parsed.warnings.includes('unparseable') ? [] : linksInValue(parsed.properties);
}

function linksInValue(value: unknown): readonly Pick<OutboundLink, 'target' | 'linkpath'>[] {
	if (value !== null && typeof value === 'object') {
		return Object.values(value).flatMap(linksInValue);
	}
	if (typeof value !== 'string') {
		return [];
	}
	const inner = WHOLE_WIKILINK.exec(value)?.[1];
	if (inner !== undefined) {
		const link = wikilinkAt(inner, false, 0, 0);
		return link === null ? [] : [link];
	}
	const link = markdownTargetOf(WHOLE_MARKDOWN_LINK.exec(value)?.[1] ?? '');
	// Unlike in the text, Obsidian takes a destination that cannot be decoded as it is written.
	return link === null ? [] : [{ target: link.target, linkpath: link.linkpath ?? link.target }];
}

/**
 * One `[[…]]`, split into target, fragment, and alias.
 *
 * `null` for a link with no target before the `#`, which is the `[[#Heading]]` form.
 */
function wikilinkAt(
	inner: string,
	embed: boolean,
	offset: number,
	line: number,
): OutboundLink | null {
	const pipe = inner.indexOf('|');
	// In a table the pipe is written `\|`, and that backslash is not part of the name.
	const head = (pipe < 0 ? inner : inner.slice(0, pipe).replace(/\\$/, '')).trim();
	const alias = pipe < 0 ? null : inner.slice(pipe + 1).trim();

	const hash = head.indexOf('#');
	const target = (hash < 0 ? head : head.slice(0, hash)).trim();
	if (target.length === 0) {
		return null;
	}

	// An empty alias is not an alias: `[[Beta|]]` displays the target, so reporting
	// `aliased: true` with empty text would be two fields describing nothing.
	const shown = alias !== null && alias.length > 0;

	return Object.freeze({
		target,
		linkpath: target.replace(NO_BREAK_SPACES, ' '),
		fragment: hash < 0 ? null : head.slice(hash + 1).trim(),
		text: shown ? alias : target,
		aliased: shown,
		embed,
		syntax: 'wikilink' as const,
		offset,
		line,
	});
}

/**
 * The vault-relative destination of a markdown link, or `null` when it names
 * something that is not a vault reference.
 *
 * The syntax around the destination is removed — a quoted title, angle brackets, a
 * fully quoted destination — and the fragment is split off. `target` is otherwise as
 * written, so an agent can find it in the note. `linkpath` is the decoded form, which is
 * what Obsidian looks up, or `null` when a `%` in it cannot be decoded.
 */
function markdownTargetOf(
	destination: string,
): { readonly target: string; readonly fragment: string | null; readonly linkpath: string | null } | null {
	let text = destination.trim().replace(LINK_TITLE, '').trim();
	const angled = ANGLE_BRACKETED.exec(text);
	if (angled?.[1] !== undefined) {
		text = angled[1].trim();
	} else if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
		text = text.slice(1, -1).trim();
	}

	if (text.length === 0 || text.startsWith('#') || text.startsWith('//') || URI_SCHEME.test(text)) {
		return null;
	}

	const hash = text.indexOf('#');
	const target = hash < 0 ? text : text.slice(0, hash).trim();
	let linkpath: string | null = null;
	try {
		// Not `decodeURIComponent`: Obsidian leaves `%2F`, `%23`, `%26`, and the like as they are.
		linkpath = decodeURI(target).replace(NO_BREAK_SPACES, ' ');
	} catch {
		// A `%` that encodes nothing.
	}
	return { target, fragment: hash < 0 ? null : text.slice(hash + 1), linkpath };
}

/* ------------------------------------------------------------------------- *
 * The snapshot
 * ------------------------------------------------------------------------- */

/**
 * Everything structure a note read needs, derived from one string.
 *
 * This is the snapshot in its entirety. A caller that reads the bytes once and
 * calls this once cannot produce a response whose structure describes a different
 * revision of the file than its content does, because there is no second source
 * for the two halves to disagree with.
 *
 * ## `links` is deliberately absent — REPORTED rather than added
 *
 * `readOutboundLinks` and `readPropertyLinks` read the same bytes and carry the same guarantee, so
 * including it here would be consistent. It is not, for one reason: `parseNote` runs
 * on **every** note read in this API, including the ones that publish no structure
 * and the ones that publish only link *counts* from the cache. A caller would then
 * pay a link scan, on every read, for a field that no existing route returns — and
 * adding it to `data` as well would be a contract change on routes this task does
 * not own.
 *
 * The extractor is therefore a separate entry point, and the route that wants links
 * calls `snapshotOf` and then parses the same `content` it got. The snapshot
 * guarantee is intact either way: there is still only one read, and the string the
 * links were parsed from is the string the response is built from.
 */
export interface ParsedNote {
	readonly properties: Readonly<Record<string, unknown>>;
	readonly warnings: readonly FrontMatterWarning[];
	readonly headings: readonly MarkdownHeading[];
	readonly tags: readonly InlineTag[];
	readonly frontMatter: FrontMatterSplit;
}

/**
 * Parse a note completely: properties, headings, and inline tags from one string.
 *
 * One call rather than three so the snapshot guarantee is structural. Three calls
 * would each be pure, but a caller could read the file between them and reassemble
 * the halves — and nothing would object, because nothing about three pure
 * functions over one string is wrong in isolation. That is the failure this whole
 * module exists to make impossible, so it is made impossible by the shape of the
 * API rather than by a comment asking people not to.
 */
export function parseNote(content: string): ParsedNote {
	const frontMatter = splitFrontMatter(content);
	const properties = readProperties(content);

	return {
		properties: properties.properties,
		warnings: properties.warnings,
		headings: readHeadings(content),
		tags: readInlineTags(content),
		frontMatter,
	};
}
