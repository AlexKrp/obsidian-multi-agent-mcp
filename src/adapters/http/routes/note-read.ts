/**
 * The vocabulary `GET /v1/note`, `/v1/revision`, `/v1/note/structure`, `/v1/note/properties`, and
 * `/v1/note/links` share.
 *
 * ## Why one module and not five copies
 *
 * Five routes project the same note, and every one of them needs the same seven things: the `path`
 * parameter, the budget parameters, the heading shape, the link-count shape, the property narrowing,
 * the snapshot, and the `NOTE_NOT_FOUND` refusal. Declared per route they would be five spellings of
 * one thing, and — worse for a repository whose first priority is a durable contract — five
 * *components* with the same name in the generated document, which is a schema an agent cannot choose
 * between. `GET /v1/capabilities` and `GET /v1/health` already made this argument for the transport
 * block, and the honest resolution is the same one: one declaration, declared here, imported by each
 * route.
 *
 * ## The snapshot guarantee, and where it is enforced
 *
 * docs/concurrency.md, "Snapshot consistency":
 *
 * > Content and structure in a single response are derived from the same revision of the file.
 *
 * This module is where that is enforced rather than requested. `snapshotOf` reads the bytes
 * **once** and returns the revision and the parsed structure derived from that one string, so
 * there is nothing for a caller to desynchronise: `revisionOf(content)` and `parseNote(content)`
 * are pure functions of the same value `VaultReader.read` produced.
 *
 * **`StructureReader.getStructure` is deliberately not called anywhere in this file.** That is
 * the guarantee expressed as an absence — `getFileCache` and `cachedRead` are not atomic, so a
 * response whose properties came from one and whose content came from the other describes a note
 * that never existed. `ports.ts` keeps `read` and `getStructure` as separate methods for exactly
 * this reason: mixing them must be a visible choice, not an accident.
 *
 * `GET /v1/note/links` is the one route here whose *content* comes from an Obsidian resolver rather
 * than from this parser: `resolveLink` is a vault-wide question, and the route says so in its own
 * contract. Everything it reports about the note itself still comes from the bytes `snapshotOf`
 * returned.
 *
 * ## The one thing that *is* cache-backed, and how it says so
 *
 * `linkCountsFor` uses `StructureReader.linkSnapshot()`, which is cache-backed and therefore
 * eventually consistent. That is permitted by docs/concurrency.md — "The cache serves
 * pre-filtering and graph queries" — and it is exactly the thing docs/api-contract.md's snapshot
 * blockquote is about when it says structure is "parsed from the returned bytes, never from the
 * eventually-consistent metadata cache". So the two are kept apart and the boundary is published:
 * the `links` block carries `source: "metadata_cache"`, and nothing else in any of these four
 * responses does.
 *
 * `inbound` is `null` rather than a number when the whole-table walk did not finish, because a
 * partial count published as a count is a wrong answer wearing a number. See `linkCountsFor`.
 *
 * ## Every value in `data` is charged, and only a note's text is ever cut
 *
 * One budget, one order, one rule: each part of the payload except a note's text is offered whole or not at all, in
 * the order `fitStructure` and each route state, and anything not offered is named in
 * `meta.omitted` with the ceiling that refused it. `buildContentMeta` documents the alternative
 * as inexpressible on purpose — "a response that clipped bytes out of a single item without
 * dropping a whole item has no omission to name, and must therefore still list the affected path
 * with a reason" — and a dropped field is *absent* rather than empty, so "nothing here" and
 * "this was not returned" cannot be confused.
 *
 * ## No `obsidian` import
 *
 * Nothing in this file names an Obsidian type, which is the rule that lets the whole HTTP
 * adapter be bundled and tested with no editor running.
 */

import { z } from '@hono/zod-openapi';

import { ApiError } from '../../../errors.js';
import {
	blockingReasons,
	omitted,
	remainingBytes,
	spend,
	type Budget,
	type BudgetOmissionReason,
	type OmittedItem,
} from '../../../core/budget.js';
import { MAX_BYTES_PER_RESPONSE, MAX_LINK_ROWS_WALKED } from '../../../core/limits.js';
import { parseNote, type FrontMatterWarning, type ParsedNote } from '../../../core/vault/markdown.js';
import { normalizeVaultPath, type PathNormaliser } from '../../../core/vault/paths.js';
import { frontMatterWarnings } from '../advisories.js';
import { maxBytesQueryField } from '../budget.js';
import { revisionOf } from '../../../core/vault/revision.js';
import { byteCostOf } from '../../../core/search/scan.js';
import { MAX_QUERY_CHARS } from '../../../core/search/text.js';
import {
	linkedSources,
	propertyBoolean,
	propertyNumber,
	propertyString,
	propertyStringList,
	type LinkSnapshot,
	type VaultFile,
	type VaultPorts,
} from '../../../core/vault/ports.js';
import { readonlyArray } from '../schema.js';

/* ------------------------------------------------------------------------- *
 * Paths
 * ------------------------------------------------------------------------- */

/**
 * The `path` parameter, declared once.
 *
 * `z.string()` rather than `z.string().min(1)` on purpose. An **absent** `path` is a schema
 * failure — the request does not satisfy the contract — while a **present but empty** one is a
 * path that failed the policy in `src/core/vault/paths.ts`, which answers `INVALID_PATH` with
 * `details.reason: "empty"`. A `.min(1)` here would collapse the two into one `INVALID_ARGUMENT`
 * and throw away the more specific of the two answers.
 *
 * A query value, never a path segment: docs/api-contract.md, "Addressing vault paths". The path
 * is validated by `resolveNotePath` below, which is the only way any of these routes may learn
 * what the caller asked for.
 */
export const pathQueryField = z.string().openapi({
	description:
		'The vault-relative path of the note, percent-encoded as one query value. Forward slashes, ' +
		'no leading or trailing separator, no ".." segment, no dot-prefixed segment.',
	example: 'Projects/Roadmap.md',
});

/**
 * `max_response_bytes` and its sibling query forms live in `../budget.ts`, beside the body form, so the
 * coercion difference between a query parameter and a JSON body field is stated once. See
 * `maxBytesQueryField` there, and `maxResultsQueryField` below for the one parameter that is *not*
 * a twin of anything in that module.
 *
 * `docs/audit-hono-http.md` HTTP-009: this pointer named `maxItemsQueryField`, which exists
 * nowhere in `src/` or `tests/`. The export three lines below is `maxResultsQueryField`; a
 * reader following the old name found nothing.
 */

/**
 * `max_results` on the note routes: how many items one response may carry.
 *
 * One meaning, shared with `../budget.ts` and every search and context endpoint: it bounds
 * **what comes back**. `GET /v1/audit` reaches the same conclusion for the same reason.
 *
 * **REPORTED as a deliberate non-invention.** No document publishes a ceiling for `max_results`,
 * so this parameter has none. Inventing a published limit no document states is worse than
 * leaving the byte ceiling to do the bounding — and it does bound this route, because every part
 * of the payload is offered against the byte budget regardless of what `max_results` says.
 *
 * The default is `max_link_rows_walked`, because on `GET /v1/note` this budget pays for the
 * inbound walk. It is deliberately *not* `max_files_per_request`: the walk reads no files.
 * `max_results` has no published ceiling, and the byte ceiling bounds the response either way.
 * See [phase-1-issues.md](../../../docs/phase-1-issues.md) F13.
 *
 * ## What it used to do as well
 *
 * On `GET /v1/note/structure` and `GET /v1/note/links` this one budget also paid for the inbound
 * link walk, so raising it to get more items back silently raised a walk ceiling nobody asked
 * about, and lowering it to cap an expensive walk silently capped the page. That coupling is
 * gone; the walk has its own field below.
 */
export const maxResultsQueryField = z.coerce
	.number()
	.int()
	.min(1)
	.optional()
	.default(MAX_LINK_ROWS_WALKED)
	.openapi({
		description:
			// `docs/audit-repository.md` R-012. It used to read "ceiling on the items one
			// response may carry", which on these four routes bounds nothing that is returned:
			// `offer` charges `items: 0` deliberately, because a field of a note is not one of
			// the results a `max_results` ceiling is about. So `meta.budget.returned_items` is
			// 0 on every note route, and a caller raising this got no more items — only a
			// higher walk ceiling on `GET /v1/note`.
			//
			// Said here rather than fixed, because the alternative is to start counting
			// properties and headings as "results", which would make the published item count
			// mean something no caller asked for. The knob stays; the contract now describes
			// what it does.
			'Page allowance for this response. It does **not** cap items: a note route returns one ' +
			'note, so `meta.budget.returned_items` is always 0 and raising this returns no more ' +
			'data. On `GET /v1/note` it bounds the inbound link walk only; on the other note ' +
			'routes it bounds nothing and is accepted for symmetry. Use `max_response_bytes` to ' +
			'bound a response. Default ' +
			`${MAX_LINK_ROWS_WALKED}. No published ceiling.`,
	});

/**
 * `max_inbound_rows`: how many indexed source rows the inbound link walk may visit.
 *
 * **Not the same knob as `max_results`, and that is the point of it.** The walk visits every
 * source row that links to the note — Obsidian exposes no backlink helper, so counting or listing
 * inbound links means visiting them all, and an incomplete count published as a count is a wrong
 * answer wearing a number. That is a cost of *work*, so it belongs to the caller as its own budget
 * rather than arriving as a side effect of asking for fewer results.
 *
 * The walk is charged one item per row and **zero bytes** (`walkInboundRows`), because a row the
 * response never serialises cost nothing in bytes. So this budget needs an item allowance only,
 * and it is spent before the page budget is consulted.
 *
 * The default is `max_link_rows_walked`, published in `GET /v1/capabilities` for exactly this
 * walk. It is a **default and not a ceiling**: no request is refused for exceeding it, and
 * `request_deadline_ms` and `concurrent_scans` bound the cost regardless. `GET /v1/note` and
 * `GET /v1/note/properties` have **no inbound walk** and do not publish this field — declaring it
 * there would describe something those endpoints never do.
 *
 * **No ceiling, deliberately.** A caller may ask for more rows than `max_link_rows_walked` and
 * the walk will honour it, which is correct: this walk costs one map lookup per row against a
 * table already in memory, so the controls that bound it are `request_deadline_ms` and
 * `concurrent_scans`, not a refusal. Refusing here would reject a request the server can serve
 * safely, and `RESULT_LIMIT_EXCEEDED` for a request that is not too large is a lie.
 *
 * `/v1/context` caps its inbound walk at 200, and that number does **not** transfer: its walk
 * costs an `mtime` stat per candidate — real I/O — while this one costs a lookup. A cap chosen
 * for I/O would be arbitrary here.
 */
export const maxInboundRowsQueryField = z.coerce
	.number()
	.int()
	.min(1)
	.optional()
	.default(MAX_LINK_ROWS_WALKED)
	.openapi({
		description:
			'Ceiling on the indexed source rows the inbound link walk may visit. Default ' +
			`${MAX_LINK_ROWS_WALKED}, matching max_link_rows_walked. This is a default rather than a ` +
			'ceiling: a larger value is honoured. Charged one item per row and no bytes.',
	});

/**
 * Validate one caller-supplied path and return the vault-relative form.
 *
 * One wrapper over `normalizeVaultPath` rather than four call sites of it, for two reasons: the
 * `PathNormaliser` is passed visibly at every one of them — `paths.ts` requires that argument
 * precisely so no caller can silently default it, and a wrapper that hid it would undo that — and
 * the operation id a path refusal points back at is a per-route argument that has to be stated at
 * every call site anyway.
 *
 * @throws ApiError `INVALID_PATH` on any violation of the path policy.
 */
export function resolveNotePath(raw: unknown, normalise: PathNormaliser, operation: string): string {
	return normalizeVaultPath(raw, normalise, operation);
}

/* ------------------------------------------------------------------------- *
 * `include`
 * ------------------------------------------------------------------------- */

/**
 * Every `include` value `GET /v1/note` accepts.
 *
 * ## One member, because one is documented — REPORTED rather than widened
 *
 * docs/api-contract.md, "Note reads", names exactly one value for this parameter: "`?include=`
 * lets a caller ask for less, which matters when skimming hundreds of notes. `?include=metadata`
 * returns properties, tags, headings, and link counts with no body." Nothing states a second, so
 * this list does not invent one. Widening it later is additive: the value a caller already sends
 * keeps working, which is the whole test `check 3` applies.
 *
 * It is deliberately **not** the `include` of `POST /v1/context`, which is a different parameter
 * with a different vocabulary (`content`, `properties`, `headings`, `links`, `neighbours`,
 * `similar`; docs/context-retrieval.md). Two `include`s with one name and two sets would make
 * `metadata` mean two things.
 */
export const NOTE_INCLUDE_VALUES = ['metadata'] as const;

export type NoteInclude = (typeof NOTE_INCLUDE_VALUES)[number];

const INCLUDE_SET: ReadonlySet<string> = new Set<string>(NOTE_INCLUDE_VALUES);

/** The accepted set as prose, for a schema description and a refusal message. */
export const ACCEPTED_INCLUDES = NOTE_INCLUDE_VALUES.join(', ');

/** Whether a caller-supplied value is one this route serves. */
function isNoteInclude(value: string): value is NoteInclude {
	return INCLUDE_SET.has(value);
}

/**
 * `include`, as a schema field.
 * `z.string()` rather than `z.enum(NOTE_INCLUDE_VALUES)`, and that is a deliberate divergence
 * from `GET /v1/audit`'s `operation` filter. An enum is refused by the validator, and
 * `invalidArgumentFromValidation` in `errors.ts` deliberately publishes **only the field paths** —
 * so the refusal an agent would receive is "check: include", which tells it the parameter is wrong
 * and nothing about what would be right. `requireNoteInclude` refuses the same value by hand and
 * carries the accepted set across the boundary in `recovery.parameters`, which is the channel the
 * contract provides for exactly this. The trade is that the document types `include` as a string
 * rather than an enum; the description below states the accepted set, and the error states it
 * again.
 *
 * **The rejected value is not echoed.** It is caller-supplied and unbounded, and docs/security.md
 * forbids replaying one back into whichever transcript or log the response lands in — while
 * telling the agent nothing it does not already know, since it sent the value.
 */
export const includeQueryField = z
	.string()
	.optional()
	.openapi({
		description:
			`Ask for less than the whole note. Accepted values: ${ACCEPTED_INCLUDES}. ` +
			"`metadata` returns properties, tags, headings, and link counts with no body. " +
			'Omit the parameter for the full read.',
		example: 'metadata',
	});

/**
 * Resolve `include`, refusing anything outside the closed set.
 *
 * @throws ApiError `INVALID_ARGUMENT` naming the accepted set in `recovery.parameters`.
 */
export function requireNoteInclude(requested: string | undefined, operation: string): NoteInclude | undefined {
	if (requested === undefined || isNoteInclude(requested)) {
		return requested;
	}
	throw new ApiError('INVALID_ARGUMENT', `include accepts ${ACCEPTED_INCLUDES}, and nothing else.`, {
		retryable: false,
		recovery: {
			action: 'correct_request_parameters',
			tool: operation,
			parameters: { parameter: 'include', accepted: [...NOTE_INCLUDE_VALUES] },
		},
		details: { parameter: 'include', accepted: [...NOTE_INCLUDE_VALUES] },
	});
}

/* ------------------------------------------------------------------------- *
 * The snapshot
 * ------------------------------------------------------------------------- */

/**
 * Everything one read of a note establishes, derived from one string.
 *
 * `file` is the `stat` projection — `mtime` and `size` — and `content`/`revision`/`parsed` all
 * come from the same read. `ports.ts` is explicit that `mtime` and `size` are "for reporting and
 * for coarse pre-filtering" and "never a write precondition", which is why `revision` here is
 * `revisionOf(content)` and never anything from the cache or the file's own metadata.
 */
export interface NoteSnapshot {
	/** The validated, normalised vault-relative path the caller asked for. */
	readonly path: string;
	readonly file: VaultFile;
	/** The note, once. The only source of content and of structure in this module. */
	readonly content: string;
	/** `revisionOf(content)`. A content hash, so it is a valid write precondition. */
	readonly revision: string;
	/** Structure, parsed from `content`. */
	readonly parsed: ParsedNote;
}

/**
 * The one and only way a route in this adapter obtains note content or note structure.
 *
 * ## The ordering, and why it is this way round
 *
 * `getFile` first, then `read`. A file that does not exist is answered `NOTE_NOT_FOUND` **without
 * charging a read** — `docs/concurrency.md` meters file reads, and a 404 for a path nobody
 * committed should not cost the same as a 404 for a note that was deleted between two calls.
 * It also means the common absence costs one metadata lookup and zero bytes.
 *
 * A read that fails after the lookup is not caught here. `VaultReader.read` documents that it
 * throws `NOTE_NOT_FOUND` for a missing path and `INTERNAL_ERROR` for any other failure — already
 * reduced to our own codes by the adapter, because docs/security.md forbids a third-party message
 * crossing the boundary — so `reduceToApiError` in `errors.ts` does the right thing with whatever
 * arrives. A `try`/`catch` here could only add a second reduction to disagree with that one.
 */
export async function snapshotOf(ports: VaultPorts, path: string): Promise<NoteSnapshot> {
	const file = await ports.files.getFile(path);
	if (file === null) {
		throw noteNotFound(path);
	}

	// The stat travels with the bytes it describes, so `file`'s own — taken before the
	// read — is not reported beside content that may since have changed. A response
	// carrying a `size` from a different instant is arithmetically self-contradictory.
	const snapshot = await ports.files.read(path);
	return Object.freeze({
		path,
		file: Object.freeze({ ...file, mtime: snapshot.mtime, size: snapshot.size }),
		content: snapshot.content,
		revision: revisionOf(snapshot.content),
		parsed: parseNote(snapshot.content),
	});
}

/** What a precondition probe establishes: the revision and the stat values, and nothing parsed. */
export interface RevisionProbe {
	readonly path: string;
	readonly file: VaultFile;
	readonly revision: string;
}

/**
 * A precondition probe: one read, one hash, no parse.
 *
 * Deliberately **not** `snapshotOf`. The difference is `parseNote(content)` — a frontmatter YAML
 * parse, a fence mask over every line, and a heading and tag scan — which `GET /v1/revision` has
 * no use for. Swallowing a parse the route does not need would make the route's own description a
 * lie: a probe over a vault of ten thousand notes would cost ten thousand YAML parses to answer a
 * question about ten thousand digests.
 *
 * Everything else is identical to `snapshotOf`, deliberately: the same `getFile` before `read` so a
 * missing note costs no read, the same `revisionOf(content)` so the revision a probe reports is the
 * revision a read reports, and the same `NOTE_NOT_FOUND`. Two implementations of "what is this
 * note's revision" would be two answers to one question, and they would drift.
 *
 * The snapshot guarantee is not weakened by skipping the parse — a revision is a hash of the bytes,
 * so it is *more* tied to them than a parse is.
 */
export async function revisionProbeOf(ports: VaultPorts, path: string): Promise<RevisionProbe> {
	const file = await ports.files.getFile(path);
	if (file === null) {
		throw noteNotFound(path);
	}

	const snapshot = await ports.files.read(path);
	// Same stat discipline as `snapshotOf`: the probe reports the bytes it hashed, and
	// a stat describing a different instant would say `size: 0` beside a real digest.
	return Object.freeze({
		path,
		file: Object.freeze({ ...file, mtime: snapshot.mtime, size: snapshot.size }),
		revision: revisionOf(snapshot.content),
	});
}

/**
 * `NOTE_NOT_FOUND`, with a remedy the caller can actually take.
 * The message names the path because it has already passed `normalizeVaultPath`: it is
 * vault-relative and contains no host directory, so echoing it reveals nothing the caller does not
 * know — the opposite of `invalidPath`, which refuses to echo a string that failed the policy.
 *
 * `search_text` is the tool name docs/agent-tools.md publishes, not one invented here: a caller
 * holding a stale path is best served by the search that finds the note that replaced it.
 */
export function noteNotFound(path: string): ApiError {
	const name = path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/i, '') || path;
	return new ApiError('NOTE_NOT_FOUND', `The vault holds no note at ${path}.`, {
		retryable: false,
		recovery: {
			action: 'search_text',
			tool: 'search_text',
			parameters: { query: name.slice(0, MAX_QUERY_CHARS) },
		},
		details: { path },
	});
}

/* ------------------------------------------------------------------------- *
 * Budgets
 * ------------------------------------------------------------------------- */

/**
 * Refuse a budget above the published ceiling.
 *
 * REPORTED: this was one of **three** copies of the check, and the other two are
 * gone. All of them now live in `src/core/budget.ts` as
 * `requireAcceptableByteBudget`. See `docs/phase-1-issues.md`, F1.
 */

/**
 * Offer one part to the budget, whole or not at all.
 *
 * `items` is `0` for every data part: a field of a note is not one of the "items" a
 * `max_results` ceiling is about, and charging it as one would make `budget.returned_items` count
 * properties rather than results.
 *
 * A part that does not fit is reported as `null` rather than trimmed, which is what makes
 * `buildContentMeta`'s derived `truncated` honest: the caller named an omission, so the response
 * claims to be partial, and the affected path is in `omitted`.
 */
export function offer<T>(
	budget: Budget,
	value: T,
): { readonly budget: Budget; readonly taken: boolean; readonly reason: BudgetOmissionReason | null } {
	const cost = byteCostOf(value);
	const blocked = blockingReasons(budget, cost, 0);
	if (blocked.length > 0) {
		return { budget, taken: false, reason: blocked[0] ?? 'max_bytes' };
	}
	return { budget: spend(budget, cost, 0), taken: true, reason: null };
}

/**
 * The omission a dropped payload part produces.
 *
 * `relation` is `OmittedItem.relation` — "why the item was a candidate at all" — so `properties`,
 * `headings`, `tags`, `links`, `content`, and `inbound` are the relations these routes report.
 * `path` is the note, which is where a dropped part can be found again.
 */
/**
 * The part of a text from `from` on that fits the budget, ending after a whole line when one fits.
 *
 * Returns where it ends. That is `from` itself when not even one character fits.
 */
export function fittingEnd(budget: Budget, text: string, from: number): number {
	const fits = (end: number): boolean => offer(budget, text.slice(from, end)).taken;
	if (fits(text.length)) {
		return text.length;
	}
	let low = from;
	// A character costs at least one byte, so nothing past this can fit.
	let high = Math.min(text.length, from + remainingBytes(budget) + 1);
	while (high - low > 1) {
		const middle = Math.floor((low + high) / 2);
		if (fits(middle)) {
			low = middle;
		} else {
			high = middle;
		}
	}
	if (low === from) {
		return from;
	}
	const line = text.lastIndexOf('\n', low - 1) + 1;
	if (line > from) {
		return line;
	}
	// One very long line: cut inside it, but never between the two halves of one character.
	return /[\ud800-\udbff]/.test(text.charAt(low - 1)) ? low - 1 : low;
}

export function partOmitted(path: string, relation: string, reason: BudgetOmissionReason): OmittedItem {
	return omitted(path, reason, relation);
}

/* ------------------------------------------------------------------------- *
 * Properties
 * ------------------------------------------------------------------------- */

/** One property map: key to a value narrowed to something JSON can carry. */
export interface NotePropertyMap {
	readonly [key: string]: NoteProperty;
}

/**
 * A property value, narrowed to something JSON can carry faithfully.
 *
 * `string | number | boolean | null`, an array, or a nested mapping. Obsidian's frontmatter is
 * arbitrary YAML and a nested mapping is ordinary, so the projection is recursive rather than a
 * bag of four scalars: a projection that could not express `related:\n  owner: gin` would have to
 * either drop it or invent an empty value, and both are wrong answers this repository treats as
 * defects.
 *
 * What is **not** here is `Date`, `Map`, `Set`, `NaN`, `Infinity`, a function, a symbol, or a
 * bigint. `!!omap` builds a `Map` and `.nan` a `NaN`, so those are reachable; `JSON.stringify` would
 * change them silently, which is what the boundary narrowers exist to prevent. They
 * are returned as `null` and counted, and the count is reported in `meta.warnings` — see
 * `narrowProperties`.
 */
export type NoteProperty =
	| string
	| number
	| boolean
	| null
	| readonly NoteProperty[]
	| NotePropertyMap;

/**
 * The recursive property schema.
 *
 * Recursive because the value type is. `z.lazy` is what makes a self-referential `$ref` possible
 * in the generated document; `@asteasolutions/zod-to-openapi` emits it as a `NoteProperty`
 * component that refers to itself, which is the only honest encoding of "arbitrary JSON-shaped
 * YAML".
 */
export const notePropertySchema: z.ZodType<NoteProperty> = z.lazy(() =>
	z
		.union([
			z.string(),
			z.number(),
			z.boolean(),
			z.null(),
			z.array(notePropertySchema),
			z.record(z.string(), notePropertySchema),
		])
		.openapi('NoteProperty'),
);

/**
 * One property map, and how many of its values could not be represented.
 *
 * `unrepresentable` is reported rather than absorbed. A caller reading `created: null` needs to
 * know whether the note wrote `created:` or wrote `created: .nan` and this API could not say;
 * those are different notes and only one of them is an answer.
 */
export interface NarrowedProperties {
	readonly properties: NotePropertyMap;
	readonly unrepresentable: number;
}

/**
 * Narrow a parsed property map to JSON.
 *
 * ## Every scalar goes through the boundary narrowers
 *
 * `propertyString`, `propertyNumber`, `propertyBoolean`, and `propertyStringList` are the whole
 * narrowing policy, in one place, in `src/core/vault/ports.ts`, and `ports.ts` says so
 * explicitly: "Every consumer of a property in this API narrows at the boundary … The two sources
 * converge on the same `unknown` values and therefore on the same narrowers." A caller that
 * reached for `typeof` itself would be a third policy, free to disagree.
 *
 * They take a *record and a key*, so the bare value is wrapped in a one-key record to reach them.
 * That is deliberate rather than incidental: it means this projection cannot drift from the policy
 * by reimplementing it, and the wrapper is the only accommodation.
 *
 * `propertyStringList` is consulted only for a list that is **entirely** strings, because it
 * filters non-string members out — and a filtered member is a property the agent believes is
 * absent. A mixed list recurses instead.
 *
 * ## Keys are sorted, so two identical notes serialise identically
 *
 * `Object.keys` order is insertion order, which for a YAML mapping is document order; a sorted
 * projection makes the response byte-stable for the same content, which is what lets a test assert
 * on it and lets `returned_bytes` be reproducible.
 *
 * ## The count is exact, at every depth
 *
 * `unrepresentable` is threaded down through the recursion rather than counted at the top level
 * only, so a `Date` buried inside `meta.created` is counted the same as a `Date` at the root. A
 * counter that only saw the top level would under-report, and a warning that says "1 value" when
 * three were nulled is worse than no warning at all.
 */
export function narrowProperties(raw: Readonly<Record<string, unknown>>): NarrowedProperties {
	const properties: Record<string, NoteProperty> = {};
	const counter: Narrowing = { unrepresentable: 0 };

	for (const key of Object.keys(raw).sort()) {
		properties[key] = narrowValue({ [key]: raw[key] }, key, counter);
	}

	return { properties: Object.freeze(properties), unrepresentable: counter.unrepresentable };
}

/** Values JSON cannot carry are replaced by `null` and counted here. */
interface Narrowing {
	unrepresentable: number;
}

/** `null` for a value that has no JSON spelling, counted rather than reported as itself. */
function countedNull(counter: Narrowing): null {
	counter.unrepresentable += 1;
	return null;
}

/**
 * One value, narrowed. `holder` carries it under `key` so the core narrowers can be used.
 *
 * The `null` return is ambiguous on its own — a note may have written a real YAML null — so every
 * `null` produced here for a non-null input is counted, and the routes warn rather than resolving
 * it in this function.
 */
function narrowValue(holder: Readonly<Record<string, unknown>>, key: string, counter: Narrowing): NoteProperty {
	const asText = propertyString(holder, key);
	if (asText !== undefined) {
		return asText;
	}

	const asCount = propertyNumber(holder, key);
	if (asCount !== undefined) {
		return asCount;
	}

	const asFlag = propertyBoolean(holder, key);
	if (asFlag !== undefined) {
		return asFlag;
	}

	const value = holder[key];

	if (Array.isArray(value)) {
		const text = propertyStringList(holder, key);
		// Only a wholly-textual list is taken from `propertyStringList`; it drops every other
		// member, and a dropped member is a value the agent would believe was never written. An
		// empty list is the honest answer either way, so the wholly-textual case covers it.
		if (text.length === value.length) {
			return text;
		}
		return Object.freeze(value.map((entry) => narrowBare(entry, counter)));
	}

	if (isPlainMapping(value)) {
		const nested: Record<string, NoteProperty> = {};
		for (const nestedKey of Object.keys(value).sort()) {
			nested[nestedKey] = narrowBare(value[nestedKey], counter);
		}
		return Object.freeze(nested);
	}

	if (value === null) {
		return null;
	}

	// A real YAML null is answered above. Everything else that reaches here is a shape JSON has no
	// spelling for — `NaN`, `±Infinity`, a `Date`, a `Map`, a function — and reporting `0`, or the
	// value, would be a lie about what the note says.
	return countedNull(counter);
}

/** One array member or one nested value, with no key to narrow by. */
function narrowBare(value: unknown, counter: Narrowing): NoteProperty {
	if (value === null || typeof value === 'boolean' || typeof value === 'string') {
		return value;
	}
	if (typeof value === 'number') {
		// `propertyNumber` refused it, so it is `NaN` or `±Infinity`.
		return propertyNumber({ value }, 'value') ?? countedNull(counter);
	}
	if (Array.isArray(value)) {
		return Object.freeze(value.map((entry) => narrowBare(entry, counter)));
	}
	if (isPlainMapping(value)) {
		const nested: Record<string, NoteProperty> = {};
		for (const nestedKey of Object.keys(value).sort()) {
			nested[nestedKey] = narrowBare(value[nestedKey], counter);
		}
		return Object.freeze(nested);
	}
	return countedNull(counter);
}

/**
 * Whether a value is a plain `{}`-shaped mapping.
 *
 * The same test `readProperties` applies to a whole frontmatter block, for the same reason: a
 * `Date` or a `Map` is an object, spreading it produces its guts rather than its entries, and
 * `JSON.stringify` produces an ISO instant the author never wrote.
 */
function isPlainMapping(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return false;
	}
	const prototype: unknown = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

/* ------------------------------------------------------------------------- *
 * Headings and tags
 * ------------------------------------------------------------------------- */

/**
 * One ATX heading, projected for the wire.
 *
 * ## `offset` and nothing else — REPORTED, and the reason is a core inconsistency
 *
 * `MarkdownHeading` in `src/core/vault/markdown.ts` carries both `offset` and `line`, and they are
 * **in different units**: `offset` is `bodyOffset + line.start`, an index into the whole note,
 * while `line` is `line.number` from `readLines(body)` — a line number within the body *after* the
 * properties block. For a note with no frontmatter the two agree by accident; for a note with one,
 * `line: 0` is the first body line, not the first line of the note.
 *
 * Publishing both under names that do not say which is which would hand an agent two positions that
 * look interchangeable and are not — and pairing them produces an edit range pointing at the wrong
 * text, which is how `AGENTS.md`'s "do not repeat" list describes a section edit going wrong. So
 * this projection publishes `offset`, which is unambiguous and directly checkable: slice the note at
 * `offset` and you are on the `#`.
 *
 * **The fix belongs in `src/core/vault/markdown.ts`**, which is not this task's to change: either
 * `line` should be shifted by the frontmatter line count so both are note-relative, or it should be
 * renamed to `bodyLine` so its unit is in the name. Until then an agent wanting a line number can
 * derive one from `offset`, and the derivation is in the only unit the contract publishes.
 */
export const noteHeadingSchema = z
	.object({
		level: z.number().int().min(1).max(6),
		text: z.string(),
		offset: z
			.number()
			.int()
			.nonnegative()
			.openapi({
				description:
					'Character offset of the first # within the note as stored, frontmatter included. ' +
					'Slicing the note at this offset yields the heading line.',
			}),
	})
	.openapi('NoteHeading');

export type NoteHeading = {
	readonly level: number;
	readonly text: string;
	readonly offset: number;
};

/**
 * Headings in document order, with their positions.
 *
 * No offset arithmetic of this file's own: `readHeadings` already resolved frontmatter offsets and
 * skips fenced code, and recomputing either here would be a second answer to a question core has
 * answered once.
 */
export function headingsOf(parsed: ParsedNote): readonly NoteHeading[] {
	return Object.freeze(
		parsed.headings.map((heading) =>
			Object.freeze({ level: heading.level, text: heading.text, offset: heading.offset }),
		),
	);
}

/**
 * Distinct inline tag names, in first-appearance order.
 *
 * **`name`, not `tag`:** the field carries no `#`. docs/api-contract.md's `GET /v1/note` example
 * shows `"tags": ["project/obsidian"]`, and `markdown.ts` records that `InlineTag.name` "is the
 * form the response layer maps through".
 *
 * **De-duplicated.** `readInlineTags` returns *occurrences*, because that is what Obsidian's cache
 * holds and what a caller needs offsets for. A `tags` list of names is a different question, and
 * a note that mentions `#project` three times should not spend the agent's context three times
 * answering it. Tags inside code spans and fenced blocks are already excluded by core, and a
 * `tags:` frontmatter property is a *property*, not an inline tag — the two are different surfaces
 * and this list does not blur them.
 */
export function tagsOf(parsed: ParsedNote): readonly string[] {
	const seen = new Set<string>();
	const names: string[] = [];
	for (const tag of parsed.tags) {
		if (!seen.has(tag.name)) {
			seen.add(tag.name);
			names.push(tag.name);
		}
	}
	return Object.freeze(names);
}

/**
 * The frontmatter warnings, as a closed set.
 *
 * The literals duplicate `FrontMatterWarning` in `src/core/vault/markdown.ts`, which exports the
 * union rather than the array — and `z.enum` needs a tuple. **The duplication is caught at compile
 * time**, in the direction that matters: `parseNote().warnings` is `readonly FrontMatterWarning[]`,
 * and each route hands it to `c.json` against a schema typed from *this* list. A warning core adds
 * and this list does not would therefore fail `task typecheck` at the assignment, rather than
 * reaching an agent as a value its schema cannot describe.
 */
export const FRONT_MATTER_WARNINGS = ['unterminated', 'not_a_mapping', 'unparseable'] as const satisfies readonly FrontMatterWarning[];

export const frontMatterWarningSchema = z.enum(FRONT_MATTER_WARNINGS).openapi('FrontMatterWarning');

/* ------------------------------------------------------------------------- *
 * Link counts
 * ------------------------------------------------------------------------- */

/**
 * Link counts, and the declared staleness of their source.
 *
 * `source` is a literal rather than a string so the provenance travels **in the contract** rather
 * than in a note: this block is the only part of any of these four responses that is not derived
 * from the bytes, and an agent that is owed a snapshot guarantee has to be able to see which part
 * of a response the guarantee covers. docs/concurrency.md accepts the cache for graph queries
 * precisely because "the whole-vault view is the point"; `docs/api-contract.md`'s snapshot
 * blockquote excludes it from content and structure. This field is where those two rules meet.
 */
export const noteLinkCountsSchema = z
	.object({
		outbound: z.number().int().nonnegative().openapi({ description: 'Resolved link occurrences leaving this note.' }),
		inbound: z
			.number()
			.int()
			.nonnegative()
			.nullable()
			.openapi({
				description:
					'Link occurrences pointing at this note, or null when the whole-table walk did not ' +
					'finish inside max_results. Null is not zero: it means "not counted", and the reason ' +
					'appears in meta.omitted with relation "inbound".',
			}),
		unresolved: z
			.number()
			.int()
			.nonnegative()
			.openapi({ description: 'Link occurrences in this note that resolve to nothing.' }),
		source: z.literal('metadata_cache').openapi({
			description:
				'These counts come from Obsidian\u2019s eventually-consistent link index, not from the ' +
				'bytes in this response. Every other field here does. Inbound additionally requires ' +
				'walking every source row in the index.',
		}),
	})
	.openapi('NoteLinkCounts');

/** The same shape, as the projection produces it. */
export type NoteLinkCountsValue = {
	readonly outbound: number;
	readonly inbound: number | null;
	readonly unresolved: number;
	readonly source: 'metadata_cache';
};

/**
 * Link counts for one note, plus the budget they consumed.
 *
 * ## Why inbound is expensive and outbound is not
 *
 * `metadataCache.resolvedLinks` is a **forward**-link index: its keys are source paths and its
 * values are rows keyed by destination. Outbound is therefore one row lookup — `resolved[path]` —
 * and unresolved likewise. **Inbound has no index at all**, because Obsidian exposes no backlink
 * helper: counting it means visiting every source row and reading one entry from each.
 *
 * That walk is unbounded by anything in the request, which is why it is the one thing on these
 * routes that is budgeted by *items* rather than by bytes: each row visited is charged one item
 * against `max_results`, so a caller who needs inbound over a large vault asks for more rows (or a
 * vault search), and a caller who does not gets a declared `null` rather than a wait.
 *
 * ## `null` rather than a partial count
 *
 * A walk that stopped halfway has a lower bound, not a count. Publishing the lower bound as
 * `inbound` would be a wrong answer wearing a number, which is the failure mode this whole
 * repository is organised against — `buildContentMeta` will not even let a response claim to be
 * truncated without naming what it dropped. So the field is `null` and the omission is named with
 * `relation: "inbound"`.
 *
 * Rows are visited in sorted order (`linkedSources` sorts), so the set counted before a budget ran
 * out is the same set on every run rather than whatever the key iteration happened to reach first.
 *
 * The walk itself lives in `walkInboundRows` below, shared with `GET /v1/note/links`, because the
 * budget rule — one item per row, zero bytes, stop *before* the row that will not fit, and `null`
 * rather than a partial result — is one rule. Two copies of it would eventually disagree about
 * when a count is reportable, and that disagreement would be invisible from either route.
 *
 * **The `budget` argument is the walk's own allowance, not the caller's response budget.** It used
 * to be one budget serving both, returned as `budget` for the caller to fit its response against —
 * which meant the walk silently consumed the caller's page allowance. It no longer returns a
 * budget: a caller that walks keeps its page budget untouched and can afford the same number of
 * rows *and* the same number of items.
 */
export async function linkCountsFor(
	ports: VaultPorts,
	path: string,
	budget: Budget,
): Promise<{ readonly links: NoteLinkCountsValue; readonly inboundIncomplete: boolean }> {
	const tables: LinkSnapshot = await ports.structure.linkSnapshot();
	const walked = walkInboundRows(tables, path, budget);

	return {
		links: Object.freeze({
			outbound: rowTotal(tables.resolved[path]),
			inbound: walked.rows === null ? null : totalOf(walked.rows),
			unresolved: rowTotal(tables.unresolved[path]),
			source: 'metadata_cache' as const,
		}),
		inboundIncomplete: walked.rows === null,
	};
}

/** One source that links to a note, and how many times. */
export interface InboundLinkRow {
	readonly source: string;
	readonly link_count: number;
}

/**
 * The inbound walk: every source row, in sorted order, one item each.
 *
 * `rows` is `null` — not a partial list — when the walk did not finish inside its budget, for the
 * reason `linkCountsFor` gives: a walk that stopped halfway has a lower bound, and publishing a
 * lower bound as an answer is a wrong answer wearing a number. Sources whose count is zero are
 * left out entirely, so every row returned is a source that genuinely links here.
 */
export function walkInboundRows(
	tables: LinkSnapshot,
	path: string,
	budget: Budget,
): { readonly rows: readonly InboundLinkRow[] | null; readonly budget: Budget } {
	const rows: InboundLinkRow[] = [];
	let spent = budget;

	for (const source of linkedSources(tables.resolved)) {
		// Checked *before* visiting, and charged with zero bytes, because a row costs an item and
		// no bytes: `returned_bytes` is what this response serialised, and an index row it did
		// not serialise cost nothing.
		if (blockingReasons(spent, 0, 1).length > 0) {
			return { rows: null, budget: spent };
		}
		spent = spend(spent, 0, 1);
		const count = tables.resolved[source]?.[path] ?? 0;
		if (count > 0) {
			rows.push({ source, link_count: count });
		}
	}

	return { rows: Object.freeze(rows), budget: spent };
}

/** The occurrences in a completed walk, which is the count a note read reports. */
function totalOf(rows: readonly InboundLinkRow[]): number {
	let total = 0;
	for (const row of rows) {
		total += row.link_count;
	}
	return total;
}

/** The occurrences in one row, or zero for a note with no links recorded. */
function rowTotal(row: Readonly<Record<string, number>> | undefined): number {
	let total = 0;
	if (row === undefined) {
		return 0;
	}
	for (const count of Object.values(row)) {
		total += count;
	}
	return total;
}

/* ------------------------------------------------------------------------- *
 * The structure block
 * ------------------------------------------------------------------------- */

/**
 * The parts of a note's structure, before the budget has had its say.
 *
 * `links` is always an object — `linkCountsFor` has already resolved whether `inbound` is a count
 * or `null` — so "the inbound walk was cut short" and "the link block did not fit" stay two
 * different facts with two different omissions.
 */
export interface StructureCandidate {
	readonly properties: NotePropertyMap;
	readonly headings: readonly NoteHeading[];
	readonly tags: readonly string[];
	readonly links: NoteLinkCountsValue;
	readonly warnings: readonly FrontMatterWarning[];
	readonly unrepresentableProperties: number;
}

/**
 * What fitted, what did not, and what the budget now says.
 *
 * Every member that can be absent is genuinely absent rather than empty, and `omitted` names it.
 * `{}` and `[]` mean "the note has none"; an absent key means "this was not returned", and only
 * `meta.omitted` can tell the two apart. That distinction is the whole point of the omission
 * list, so it is not collapsed here.
 *
 * `frontmatterWarnings` and `unrepresentableProperties` are the two exceptions: they are never
 * absent, because both describe the *parse* rather than the note. A note whose frontmatter is
 * broken, or whose properties could not be represented, has to be able to say so even when nothing
 * else fitted — and both also appear in `meta.warnings` in prose.
 */
export interface StructureFit {
	readonly properties?: NotePropertyMap;
	readonly headings?: readonly NoteHeading[];
	readonly tags?: readonly string[];
	readonly links?: NoteLinkCountsValue;
	readonly frontmatterWarnings: readonly FrontMatterWarning[];
	readonly unrepresentableProperties: number;
	readonly budget: Budget;
	readonly omitted: readonly OmittedItem[];
}

/**
 * Fit a note's structure into the budget, in a fixed order.
 *
 * ## The order, and why structure precedes content
 *
 * `properties`, `headings`, `tags`, `links` — ascending cost. `GET /v1/note` then offers the body
 * last, because a caller who skims hundreds of notes wants the shape of each note far more than
 * its text, and `docs/context-retrieval.md` says the same about the bundle endpoint.
 *
 * ## Each part is independent
 *
 * A part that does not fit does not stop the ones after it. Properties blowing the ceiling says
 * nothing about headings fitting, and refusing to return headings that would have fitted would
 * spend budget for nothing — or, worse, make `returned_bytes` describe a smaller response than
 * the one sent.
 */
export function fitStructure(
	path: string,
	budget: Budget,
	candidate: StructureCandidate,
	inboundIncomplete: boolean,
): StructureFit {
	const omissions: OmittedItem[] = [];

	const properties = offer(budget, candidate.properties);
	if (!properties.taken) {
		omissions.push(partOmitted(path, 'properties', properties.reason ?? 'max_bytes'));
	}

	const headings = offer(properties.budget, candidate.headings);
	if (!headings.taken) {
		omissions.push(partOmitted(path, 'headings', headings.reason ?? 'max_bytes'));
	}

	const tags = offer(headings.budget, candidate.tags);
	if (!tags.taken) {
		omissions.push(partOmitted(path, 'tags', tags.reason ?? 'max_bytes'));
	}

	const links = offer(tags.budget, candidate.links);
	if (!links.taken) {
		omissions.push(partOmitted(path, 'links', links.reason ?? 'max_bytes'));
	}

	// Declared after the byte passes rather than among them: this is not a part that failed to
	// fit but a *question the budget could not afford to answer*, and it has its own reason.
	if (inboundIncomplete) {
		omissions.push(omitted(path, 'max_items', 'inbound'));
	}

	return {
		...(properties.taken ? { properties: candidate.properties } : {}),
		...(headings.taken ? { headings: candidate.headings } : {}),
		...(tags.taken ? { tags: candidate.tags } : {}),
		...(links.taken ? { links: candidate.links } : {}),
		frontmatterWarnings: candidate.warnings,
		unrepresentableProperties: candidate.unrepresentableProperties,
		budget: links.budget,
		omitted: Object.freeze(omissions),
	};
}

/* ------------------------------------------------------------------------- *
 * Advisory text
 * ------------------------------------------------------------------------- */

/**
 * `meta.warnings` for the facts a caller must know and cannot derive from the payload.
 *
 * These are the human-legible channel for a fact that is already machine-visible elsewhere: the
 * `source` field on the link block says the counts are cache-backed, and this says so in words an
 * agent can put in front of a person. `GET /v1/audit` uses the channel the same way for a
 * discarded history.
 */
export function advisoryWarnings(input: {
	readonly inboundIncomplete: boolean;
	readonly unrepresentableProperties: number;
	readonly frontmatterWarnings: readonly FrontMatterWarning[];
}): readonly string[] {
	const lines: string[] = [];

	if (input.inboundIncomplete) {
		lines.push(
			'Inbound link count is null rather than a number: Obsidian indexes links in one direction, ' +
				'so counting backlinks means walking every source row in the index, and the walk did not ' +
				'finish. Use read_note_links with direction=in for the links themselves.',
		);
	}

	if (input.unrepresentableProperties > 0) {
		lines.push(
			`${String(input.unrepresentableProperties)} property value(s) could not be represented as JSON ` +
				'and are returned as null. A YAML date or an out-of-range number is the usual cause; the ' +
				'note itself was read and parsed correctly.',
		);
	}

	// The frontmatter prose lives in `advisories.ts` because `POST /v1/context` reads frontmatter
	// too and needs the same sentences. `src/core/context/service.ts:452` returns ids rather than
	// prose precisely so this can be one renderer rather than two.
	lines.push(...frontMatterWarnings(input.frontmatterWarnings));

	return Object.freeze(lines);
}

/* ------------------------------------------------------------------------- *
 * Shared query schemas
 * ------------------------------------------------------------------------- */

/** The parameters of `GET /v1/revision`: a path and nothing else. */
export const pathQuerySchema = z.strictObject({ path: pathQueryField }).openapi('VaultPathQuery');

/** `GET /v1/note`'s parameters: a path, an `include`, and both budgets. */
export const noteQuerySchema = z
	.strictObject({
		path: pathQueryField,
		include: includeQueryField,
		content_from: z.coerce.number().int().min(0).optional().openapi({
			description:
				'Read only the text, from this character offset on: for a note too long for one answer, or for ' +
				'one section, from the offset of its heading. As many whole lines as fit are returned, and ' +
				'content_range says where they end. Not with include=metadata.',
		}),
		section: z.string().min(1).optional().openapi({
			description:
				'Read only the text under this heading, subheadings included. The heading without its hashes, compared ' +
				'exactly. When several headings have that text, put the ones above it first: "Project A > Tasks". ' +
				'Not with include=metadata.',
			example: 'Project A > Tasks',
		}),
		max_response_bytes: maxBytesQueryField,
		max_results: maxResultsQueryField,
	})
	.openapi('NoteQuery');

/**
 * The parameters of `/v1/note/structure`.
 *
 * Publishes `max_inbound_rows` because this route runs the inbound link walk and a caller must be
 * able to price it.
 */
export const structureQuerySchema = z
	.strictObject({
		path: pathQueryField,
		max_response_bytes: maxBytesQueryField,
		max_results: maxResultsQueryField,
		max_inbound_rows: maxInboundRowsQueryField,
	})
	.openapi('NoteStructureQuery');

/**
 * The parameters of `/v1/note/properties`.
 *
 * **Deliberately a separate schema from `structureQuerySchema`, not a shared one.** It was sharing
 * `structureQuerySchema`, and sharing was right while the two were field-for-field identical. Adding
 * `max_inbound_rows` broke that: `/v1/note/properties` never walks the link index, so a knob named
 * for an inbound walk on this endpoint would describe something it does not do. The one-parameter
 * difference is the reason, and it is recorded here so the two are not re-merged.
 *
 * The tradeoff is a component name an agent must choose between rather than one shared component.
 * That is the lesser cost: an agent that picks the wrong query schema still gets a working request,
 * whereas a parameter that promises a walk it will never perform is a promise it cannot keep.
 */
export const propertiesQuerySchema = z
	.strictObject({
		path: pathQueryField,
		max_response_bytes: maxBytesQueryField,
		max_results: maxResultsQueryField,
	})
	.openapi('NotePropertiesQuery');

/**
 * A property map, as a schema.
 *
 * **Annotated rather than inferred, and that is load-bearing.** `z.record(z.string(), …)` over a
 * recursive schema infers `Record<string, NoteProperty>`, and `NoteProperty` contains
 * `NotePropertyMap`, whose index signature points back at `NoteProperty` — so every use site
 * re-expands the same cycle. Downstream of a route definition that is `OpenAPIHono`'s own generic
 * machinery, and it terminates in `TS2589: Type instantiation is excessively deep and possibly
 * infinite`. Naming the output type breaks the inference chain here, once, and the recursive type
 * is then only expanded lazily by a consumer that actually asks.
 *
 * The wire shape is unaffected: the generated component is still a `NoteProperty` that refers to
 * itself, which is the only honest encoding of arbitrary YAML.
 */
export const notePropertyMapSchema: z.ZodType<NotePropertyMap> = z.record(z.string(), notePropertySchema);

/** A list of headings on the wire. */
export const noteHeadingListSchema = readonlyArray(noteHeadingSchema);

/** A distinct inline tag name. Plain strings, matching the `GET /v1/note` example. */
export const noteTagListSchema = readonlyArray(z.string());

/** A list of frontmatter warnings on the wire. */
export const frontMatterWarningListSchema = readonlyArray(frontMatterWarningSchema);