/**
 * Lexical text search — the service behind `POST /v1/search/text`.
 *
 * ## What a lexical search actually is, here
 *
 * **Obsidian has no `Vault.search()`.** `prepareSimpleSearch` is a pure function applied
 * to a string, so obtaining the string *is* the search: this endpoint is a bulk read
 * wearing a different hat. Ten agents searching a 5,000-note vault is up to 50,000 file
 * reads on the single event loop the user is typing in. Every control here exists because
 * of that, and docs/concurrency.md is the specification being implemented:
 *
 * 1. **Pre-filter before reading anything** — `src/core/search/prefilter.ts`, zero file
 *    reads, the single highest-value control in the project.
 * 2. **Accounting happens during work** — one cooperative-abort mechanism with two
 *    triggers, checked before each read. Neither trigger produces an error.
 * 3. **Concurrent yielding** — the scan amortises across event-loop ticks, so a keystroke
 *    gets a slot.
 * 4. **A shared result cache** — overlapping swarm questions become one scan.
 *
 * ## The two abort triggers, and why neither is an error
 *
 * | Situation | Answer |
 * | --- | --- |
 * | Budget empty when the request arrives | `RATE_LIMITED`, no work done. `RequestGuard.admit` threw before this module ran. |
 * | Budget empties **mid-scan** | Partial result: `omitted` names the first unread candidate with reason `rate_limit`, `retry_after_ms` is published, and the envelope derives `truncated`. |
 * | Deadline passes **mid-scan** | Partial result: `omitted` names it with reason `deadline`, and no retry hint — waiting does not make the work smaller. |
 *
 * One predicate (`ScanReadBudget.charge`), two triggers (`stopReason()`), one loop. The
 * mid-scan case deliberately does not return an error: the agent has useful work in hand
 * and discarding it with a 429 would be hostile (docs/concurrency.md, "Accounting
 * happens during work").
 *
 * ## Ranking is total, and that is why the scan never stops early
 *
 * Results are ordered by score descending, then path ascending, and the tie-break is not
 * cosmetic: a result set that reorders between two identical requests is not reproducible,
 * and an agent cannot cache, page, or compare an answer that moves. The cost is that a
 * query matching 5,000 notes must score all 5,000 before the top 20 are known — **the scan
 * cannot exit early once it has "enough"**, because "enough" is only knowable after the
 * last candidate. `MAX_FILES_PER_REQUEST` bounds that honestly, by naming the first
 * candidate it did not look at, rather than pretending a partial scan is a ranked answer.
 *
 * Candidates are put in path order *before* the scan (`preFilter` sorts them), so which
 * candidates a cut-short scan covered is itself reproducible rather than dependent on which
 * promise settled first.
 *
 * ## What is derived from the bytes read, and what is not
 *
 * The pre-filter narrows using the **eventually-consistent cache**, which is what makes it
 * free, and its bounded staleness is declared in `meta.scan`. Everything the response
 * *publishes about a match* — its properties, its headings, its revision, its `updated_at`,
 * and the `snippet` cut from the text — is parsed from the bytes read for **this** result.
 * So docs/concurrency.md's snapshot guarantee holds where it matters (an agent writes
 * against what it read), and the cache is used only for the whole-vault narrowing the same
 * document permits it for.
 *
 * `properties` carries **only the property names the request filtered on**, and is absent
 * when the request named none. REPORTED: docs/search.md's example item shows
 * `properties: { "status": "active" }` — the property that example filtered on — but never
 * says whether an unfiltered search returns the whole frontmatter. It does not here, for
 * three reasons. A search result is a *pointer* to a note, and a caller paging 50 results
 * does not want 50 frontmatter blocks in its context window; an item's size is then bounded
 * by the caller's own filter rather than by whatever one note happens to contain; and
 * `POST /v1/context` is the endpoint that returns properties. An agent needing a note's
 * properties reads the note or asks for context.
 *
 * `parseNote` therefore runs once per **match**, not once per candidate: matching is cheap
 * and structure parsing is not. A query that matches thousands of notes pays thousands of
 * small YAML parses, which is the same work Obsidian's own search results view does, and
 * the request deadline is what bounds it.
 *
 * ## The cursor is a position in a ranked set that a revision pins
 *
 * `next_cursor` comes from `src/core/cursor.ts`, so a cursor minted against a superseded
 * vault revision is refused rather than followed: following it would silently skip or
 * repeat results, which is the failure this repository treats as its worst. An item that did
 * not fit the byte budget is **both** named in `omitted` *and* pointed at by the cursor, so
 * a caller raising `max_response_bytes` resumes exactly there.
 *
 * REPORTED: docs/search.md shows `next_cursor` inside `data`; `docs/api-contract.md` puts it
 * in `meta`, which is where `buildContentMeta` requires it. This follows api-contract.md,
 * for the reason recorded in `src/core/envelope.ts`: an envelope cannot carry `truncated`
 * truthfully without a cursor, so the cursor belongs with it.
 *
 * ## No clocks, no timers, no `obsidian`
 *
 * `now` and `yieldToEventLoop` are injected, exactly as `src/core/ratelimit.ts` takes
 * `nowMs`. Every vault access goes through `VaultPorts`, the matcher through the
 * `TextMatcher` port, and the clock through a parameter. A test drives a mid-scan deadline
 * by advancing a fake clock one read at a time, with no timer anywhere in this repository.
 */

import { ApiError } from '../../errors.js';
import { budgetReport, omitted, requireAcceptableByteBudget, type BudgetReport, type OmittedItem } from '../budget.js';
import { MAX_FILES_PER_REQUEST } from '../limits.js';
import type { AbortReason } from '../ratelimit.js';
import { parseNote } from '../vault/markdown.js';
import type { PathNormaliser } from '../vault/paths.js';
import type { FileSnapshot, VaultFile, VaultPorts } from '../vault/ports.js';
import { revisionOf } from '../vault/revision.js';
import { canonicalKey, type ResultCache } from './cache.js';
import type { Match, TextMatcher } from './matcher.js';
import {
	createFilters,
	describeFilters,
	filtersAreCacheBacked,
	preFilter,
	type SearchFilterInput,
	type SearchFilters,
} from './prefilter.js';
import {
	scanReport,
	takePage,
	type ScanReadBudget,
	type ScanReport,
	type ScannedResult,
} from './scan.js';

/* ------------------------------------------------------------------------- *
 * Constants
 * ------------------------------------------------------------------------- */

/**
 * Candidates read between two event-loop yields.
 *
 * The eight docs/concurrency.md's "Concurrency and yielding" specifies as the within-request
 * read pool. Yielding between batches is what makes the scan cooperative: a 2,000-file scan
 * hands the event loop back 250 times instead of holding it for the whole pass, so a
 * keystroke in the editor gets a slot.
 *
 * It is a batch size, not a concurrency level. Reads are issued in candidate order and each
 * is charged before it is attempted, so which files a cut-short scan covered is fully
 * determined by the candidate order rather than by which promise settled first. That is what
 * keeps a throttled scan reproducible.
 */
export const SCAN_BATCH_SIZE = 8;

/** Most bytes one result's snippet may spend. A snippet is a locator, not an excerpt. */
export const SNIPPET_MAX_BYTES = 240;

/** Most headings one result publishes, so a pathological note cannot dominate a page. */
export const MAX_RESULT_HEADINGS = 12;

/** Most characters one query may carry. */
export const MAX_QUERY_CHARS = 256;

/** The ellipsis a clipped snippet uses. Three bytes, and the doc's example shows it. */
const ELLIPSIS = '…';
const ELLIPSIS_BYTES = 3;

/** UTF-8 bytes of one string. `String.length` would undercount every non-ASCII note. */
const utf8 = new TextEncoder();

function utf8Bytes(text: string): number {
	return utf8.encode(text).byteLength;
}

/* ------------------------------------------------------------------------- *
 * The request
 * ------------------------------------------------------------------------- */

/** One text search, as the caller states it. */
export interface TextSearchRequest {
	/**
	 * The query. Space-separated words, all of which must appear — see
	 * `createFallbackMatcher` in `matcher.ts` for the semantics this build ships. Obsidian's
	 * own differ and are not used; `docs/audit-obsidian-api.md` OBS-API-005.
	 */
	readonly query: string;
	/**
	 * Narrowing, applied against the metadata cache before any byte is read.
	 *
	 * **Raw, not normalised**: `createFilters` normalises it here, so a caller cannot
	 * assemble a half-normalised filter, and the pre-filter and the cache key are guaranteed
	 * to be talking about the same question.
	 */
	readonly filters?: SearchFilterInput;
	readonly max_response_bytes: number;
	readonly max_results: number;
	/** Opaque cursor from a previous page. Echoed verbatim; never parsed by a caller. */
	readonly cursor?: string;
	/**
	 * The vault revision this request is answered against.
	 *
	 * The caller's number, read from its runtime seam for **this** request, because the
	 * result cache and the cursor are both keyed on it: a service that read a revision of
	 * its own would answer about a different moment than the one the cursor was minted in.
	 */
	readonly vault_revision: number;
}

/* ------------------------------------------------------------------------- *
 * The result
 * ------------------------------------------------------------------------- */

/**
 * One match, as the response publishes it.
 *
 * Every field is derived from the bytes read for this result, except `path` and `title`,
 * which address those bytes.
 */
export interface TextSearchItem {
	/** Vault-relative path. */
	readonly path: string;
	/** File name without the extension. */
	readonly title: string;
	/** The matcher provider's own score, rounded. See `src/core/search/matcher.ts`. */
	readonly score: number;
	/**
	 * The text around the first match, byte-bounded. Prefixed and/or suffixed with `…` when
	 * the window does not reach the ends of the note.
	 */
	readonly snippet: string;
	/** Up to `MAX_RESULT_HEADINGS` heading texts, in document order. */
	readonly headings: readonly string[];
	/**
	 * Exactly the properties the request filtered on, parsed from the bytes read for this
	 * result. **Absent when the request named none.** See the module header.
	 */
	readonly properties?: Readonly<Record<string, unknown>>;
	/** The `mtime` of the bytes read here, as UTC ISO 8601. */
	readonly updated_at: string;
	/** Content hash of those bytes, so this item can be written against. */
	readonly revision: string;
}

/** One assembled text search, before it becomes an envelope. */
export interface TextSearchAssembly {
	readonly results: readonly TextSearchItem[];
	/** What the response spent, for `successContent`'s `ContentMetaOptions.report`. */
	readonly report: BudgetReport;
	/** Everything this response did not return, each with a reason. */
	readonly omitted: readonly OmittedItem[];
	/** This endpoint's own advisory text, for `RequestContext.warnings`. */
	readonly warnings: readonly string[];
	readonly scan: ScanReport;
	/** Where the rest of the ranked set starts. Absent on the last page. */
	readonly next_cursor?: string;
	/**
	 * Milliseconds until one more read is affordable, when a mid-scan stop was a budget
	 * exhaustion. Absent otherwise, including for a deadline stop.
	 */
	readonly retry_after_ms?: number;
}

/* ------------------------------------------------------------------------- *
 * The budget this service charges against
 * ------------------------------------------------------------------------- */

/**
 * The cooperative read discipline this scan charges against.
 *
 * Declared once, in `src/core/search/scan.ts`, because both search services charge against it
 * and `AdmissionHandle` in `src/core/ratelimit.ts` satisfies it structurally. Its whole point
 * is that none of its three methods throws: a refusal mid-scan is a truncated *result* named in
 * `omitted`, which is exactly the distinction `admit()` exists to keep separate.
 */
export type { ScanReadBudget };

/** Everything the scan needs besides the request. */
export interface TextSearchServices {
	readonly vault: VaultPorts;
	/** The matcher. `createFallbackMatcher()` for any composition without Obsidian. */
	readonly matcher: TextMatcher;
	/** The per-credential file-read budget, already admitted for this request. */
	readonly reads: ScanReadBudget;
	/** The shared result cache. Required: an absent one would make `result_cache` a lie. */
	readonly cache: ResultCache<ScannedResult<TextSearchItem>>;
	/**
	 * The delegated path normal form, **required** for the same reason `normalizeVaultPath`
	 * requires one: it decides the form the prefix filter is compared in, and defaulting it
	 * would let a caller compare in a different form from the vault and get a systematically
	 * wrong answer instead of a build failure.
	 */
	readonly normalise: PathNormaliser;
	/** Injected clock. This module reads no clock of its own. */
	readonly now: () => number;
	/** Injected event-loop yield. The caller owns its timers; this module owns none. */
	readonly yieldToEventLoop: () => Promise<void>;
}

/* ------------------------------------------------------------------------- *
 * Validation
 * ------------------------------------------------------------------------- */

/**
 * Refuse a query that cannot be a query.
 *
 * `unknown` rather than `string` because this arrives in a request body. An empty or
 * whitespace-only query is refused rather than treated as "match everything": that is the
 * most expensive request this API serves, and a caller who wants the whole vault has
 * `POST /v1/search/metadata` for it.
 *
 * @throws ApiError `INVALID_ARGUMENT`.
 */
export function requireSearchQuery(raw: unknown): string {
	const refuse = (message: string, details: Readonly<Record<string, unknown>>): ApiError =>
		new ApiError('INVALID_ARGUMENT', message, {
			retryable: false,
			recovery: {
				action: 'correct_request_parameters',
				parameters: { parameter: 'query' },
			},
			details: { parameter: 'query', ...details },
		});

	if (typeof raw !== 'string') {
		throw refuse('query must be a string.', { received: raw === null ? 'null' : typeof raw });
	}
	const query = raw.trim();
	if (query.length === 0) {
		throw refuse('query must not be empty.', { received: 'empty' });
	}
	if (query.length > MAX_QUERY_CHARS) {
		throw refuse(`query must be at most ${String(MAX_QUERY_CHARS)} characters.`, {
			length: String(query.length),
		});
	}
	return query;
}

/* ------------------------------------------------------------------------- *
 * Ranking
 * ------------------------------------------------------------------------- */

/**
 * Score descending, then path ascending.
 *
 * Exported so the rule can be asserted directly rather than inferred from a rendered page.
 * The tie-break is the load-bearing half: without it, two notes with the same score could
 * swap places between two identical requests, and a caller paging with a cursor would see
 * the same path on two pages.
 */
export function compareTextResults(left: TextSearchItem, right: TextSearchItem): number {
	if (left.score !== right.score) {
		return right.score - left.score;
	}
	if (left.path === right.path) {
		return 0;
	}
	return left.path < right.path ? -1 : 1;
}

/* ------------------------------------------------------------------------- *
 * The cache key
 * ------------------------------------------------------------------------- */

/**
 * The shared cache key: `(query, filters, budget, vault_revision)`.
 *
 * Canonical JSON, so the order a caller happened to write its property names in cannot fork
 * the key. `vault_revision` is a key part **and** the cache prunes other revisions on read;
 * both are deliberate, and the second exists so a revision nobody queries again cannot sit
 * in the cache holding memory.
 */
export function textSearchCacheKey(
	request: TextSearchRequest,
	filters: SearchFilters,
	vaultRevision: number,
): string {
	return canonicalKey({
		...textSearchQuestion(request, filters),
		max_response_bytes: request.max_response_bytes,
		max_results: request.max_results,
		vault_revision: vaultRevision,
	});
}

/**
 * The question, without the budget — and the cursor's scope.
 *
 * ## Why the budget is not part of it
 *
 * `docs/audit-repository.md` R-005 binds a cursor to what it pages through so it cannot be
 * replayed against a different query. The budget is deliberately **excluded**: a position in
 * a ranked list does not depend on how much of it the caller asked for, and raising
 * `max_response_bytes` mid-pagination to resume further is a documented, tested behaviour
 * (`tests/unit/search-text.test.ts`, "resumes exactly there"). Fingerprinting the budget would
 * refuse exactly the resumption the contract promises.
 *
 * The revision is excluded for the same reason and for a stronger one: it is checked
 * separately, by `decodeCursor`, with its own recovery.
 */
export function textSearchQuestion(
	request: TextSearchRequest,
	filters: SearchFilters,
): Record<string, unknown> {
	const properties: Record<string, unknown> = {};
	for (const property of filters.properties) {
		properties[property.name] = property.equals;
	}
	return {
		service: 'search_text',
		query: request.query.trim(),
		path_prefix: filters.pathPrefix,
		tags: filters.tags,
		properties,
		modified_after: filters.modifiedAfter,
	};
}

/* ------------------------------------------------------------------------- *
 * The service
 * ------------------------------------------------------------------------- */

/**
 * Search the vault lexically.
 *
 * The order below is the contract of this function:
 *
 * 1. Validate the request — a refusal before any read and before any cache write.
 * 2. Normalise the filters, so the pre-filter and the cache key agree on the question.
 * 3. Ask the shared cache. A hit skips the scan entirely.
 * 4. Otherwise: list (no reads), pre-filter (no reads), scan in batches under the one abort
 *    predicate, rank.
 * 5. Slice the ranked set into a page under the byte and item budgets.
 *
 * @throws ApiError `INVALID_ARGUMENT` for a bad query, cursor, or `max_results`, and
 * `RESULT_LIMIT_EXCEEDED` for `max_response_bytes` above the published ceiling. Never `RATE_LIMITED`:
 * admission already happened elsewhere, and a mid-scan stop is a partial result rather than a
 * refusal.
 */
export async function searchText(
	request: TextSearchRequest,
	services: TextSearchServices,
): Promise<TextSearchAssembly> {
	const query = requireSearchQuery(request.query);
	requireAcceptableByteBudget(request.max_response_bytes);

	const filters = createFilters(request.filters, services.normalise);
	const described = describeFilters(filters);
	const startedAt = services.now();

	const key = textSearchCacheKey({ ...request, query }, filters, request.vault_revision);
	const cached = services.cache.get(key, request.vault_revision);

	let scan: ScannedResult<TextSearchItem>;
	if (cached !== undefined) {
		scan = cached;
	} else {
		scan = await scanVault(query, filters, services);
		if (scan.complete) {
			// Only a complete scan is cached, and the cache itself refuses the rest: an
			// incomplete scan describes a moment, not the vault.
			services.cache.store(key, request.vault_revision, scan);
		}
	}

	// The cache key is already the canonical fingerprint of this question, so it is also
	// the cursor's scope: one notion of "the same question", not two.
	const page = takePage(scan.items, {
		...request,
		scope: canonicalKey(textSearchQuestion(request, filters)),
	});
	const omissions = [...scan.omitted, ...page.omitted];

	return Object.freeze({
		results: page.items,
		report: budgetReport(page.budget),
		omitted: Object.freeze(omissions),
		warnings: scan.warnings,
		scan: scanReport({
			files_considered: scan.files_considered,
			// A hit read nothing. Reporting the count the original scan made would tell an
			// agent it was throttled when it was not.
			files_read: cached === undefined ? scan.files_read : 0,
			pre_filter: described,
			pre_filter_stale: filtersAreCacheBacked(filters),
			unindexed: scan.unindexed,
			elapsed_ms: Math.max(0, services.now() - startedAt),
			result_cache: cached === undefined ? 'miss' : 'hit',
		}),
		...(page.next_cursor === undefined ? {} : { next_cursor: page.next_cursor }),
		...(scan.retry_after_ms === undefined ? {} : { retry_after_ms: scan.retry_after_ms }),
	});
}

/* ------------------------------------------------------------------------- *
 * The scan
 * ------------------------------------------------------------------------- */

/**
 * Read, match, rank — everything a cache entry needs.
 *
 * Split out from `searchText` so the cache-hit path reads as the single branch it is: a hit
 * performs none of this, which is the whole value of the cache to a swarm.
 */
async function scanVault(
	query: string,
	filters: SearchFilters,
	services: TextSearchServices,
): Promise<ScannedResult<TextSearchItem>> {
	const warnings: string[] = [];
	const omissions: OmittedItem[] = [];

	// A listing is an in-memory operation — the port documents it as reading no bytes, which
	// is what makes the pre-filter free and this the cheapest possible look at the vault.
	const files = await services.vault.files.listMarkdownFiles();
	const outcome = await preFilter({
		files,
		structure: services.vault.structure,
		filters,
		normalise: services.normalise,
		reads: services.reads,
		yieldToEventLoop: () => services.yieldToEventLoop(),
	});

	// A pre-filter that stopped early narrowed a subset of the vault, and saying so is the
	// difference between a partial answer and an answer that merely looks complete. The
	// omission carries the first file this request never judged, which is the one thing a
	// caller can act on — candidates are path-ordered, so a `path_prefix` at or after it
	// reaches the rest. `docs/audit-repository.md` R-002.
	if (outcome.stoppedAt !== null) {
		omissions.push(omitted(outcome.stoppedAt, 'rate_limit'));
		warnings.push(
			'The read budget or the deadline stopped the pre-filter, so files from ' +
				`${outcome.stoppedAt} onward were never narrowed and could match. The first is named in ` +
				'meta.omitted; ask again with a path_prefix that starts at or after it.',
		);
	}

	if (outcome.unindexed > 0) {
		warnings.push(
			`${String(outcome.unindexed)} file(s) had no metadata-cache entry, so a tag or property ` +
				'filter could not judge them and they were excluded without being read. ' +
				'meta.scan.unindexed reports the count; drop the filter or read the note directly for an ' +
				'exact answer.',
		);
	}

	// The published per-request file ceiling, applied to the work as well as to admission.
	// An admission that under-estimated its cost must not become an unbounded scan.
	const ceiling = MAX_FILES_PER_REQUEST;
	const all = outcome.candidates;
	const candidates = all.length <= ceiling ? all : all.slice(0, ceiling);
	let capped = false;
	if (candidates.length < all.length) {
		const firstUnconsidered = all[candidates.length];
		if (firstUnconsidered !== undefined) {
			capped = true;
			// The first candidate this request did not look at, which is the one thing that
			// makes the gap actionable: candidates are path-ordered, so a caller can resume
			// with a `path_prefix` at or after it.
			omissions.push(omitted(firstUnconsidered.path, 'max_items'));
			warnings.push(
				`This request may read at most ${String(ceiling)} files (max_files_per_request), so the ` +
					`scan stopped at ${firstUnconsidered.path} without reading ${String(all.length - ceiling)} ` +
					'candidate(s) the pre-filter had left. The first unconsidered candidate is named in ' +
					'meta.omitted with reason "max_items"; ask again with a path_prefix that starts at or ' +
					'after it to reach the rest.',
			);
		}
	}

	// Compiled once per scan, not once per candidate: `prepareSimpleSearch` is a factory
	// precisely so a query can be prepared and then applied thousands of times.
	const findMatch = services.matcher.match(query);

	let stopped: AbortReason | null = null;
	let stoppedAt: string | null = null;
	let unreadable = 0;
	let filesRead = 0;
	const hits: TextSearchItem[] = [];

	for (let index = 0; index < candidates.length; index += 1) {
		const candidate = candidates[index];
		if (candidate === undefined) {
			break;
		}

		// Yielded at a batch boundary, and before the abort check below, so a candidate that
		// could not be read cannot skip the hand-back that keeps this scan cooperative. The
		// check itself runs per read and is therefore *tighter* than "checked per batch"; the
		// batch only decides where to give the event loop back.
		if (index > 0 && index % SCAN_BATCH_SIZE === 0) {
			await services.yieldToEventLoop();
		}

		// The one cooperative-abort check, both triggers, once per read. `stopped` is latched
		// so a stop is final: charging past it would spend budget on work that will not be
		// returned.
		if (stopped === null && !services.reads.charge()) {
			stopped = services.reads.stopReason() ?? 'rate_limit';
			stoppedAt = candidate.path;
			break;
		}
		filesRead += 1;

		let snapshot: FileSnapshot;
		try {
			snapshot = await services.vault.files.read(candidate.path);
		} catch (error: unknown) {
			// One unreadable candidate must not fail a 2,000-file scan: the caller still has
			// every other match, and the loss is named below. A typed refusal from the port is
			// expected — `NOTE_NOT_FOUND` for a file that left the vault mid-scan,
			// `INTERNAL_ERROR` for bytes that would not decode. Anything else is a bug here and
			// is rethrown, because dressing a programming error as a content omission is how a
			// real defect survives.
			if (!(error instanceof ApiError)) {
				throw error;
			}
			unreadable += 1;
			omissions.push(omitted(candidate.path, 'not_cached'));
			continue;
		}

		const match = findMatch(snapshot.content);
		if (match !== null) {
			hits.push(itemFor(candidate, snapshot, match, filters));
		}
	}

	if (stopped !== null) {
		const path = stoppedAt ?? '';
		if (stopped === 'rate_limit') {
			omissions.push(omitted(path, 'rate_limit'));
			warnings.push(
				`The scan stopped after ${String(filesRead)} candidate read(s) because this credential's ` +
					'file-read budget ran out. The answer is partial: the first unread candidate is named ' +
					'in meta.omitted with reason "rate_limit", and meta.retry_after_ms publishes the ' +
					'interval.',
			);
		} else {
			omissions.push(omitted(path, 'deadline'));
			warnings.push(
				`The scan stopped after ${String(filesRead)} candidate read(s) at the request deadline. ` +
					'The answer is partial: the first unread candidate is named in meta.omitted with reason ' +
					'"deadline". Narrow the filter, raise the deadline within its published ceiling, or ask ' +
					'for the rest with a path_prefix.',
			);
		}
	}

	if (unreadable > 0) {
		warnings.push(
			`${String(unreadable)} candidate(s) could not be read and are named in meta.omitted with ` +
				'reason "not_cached": the vault index named a file whose bytes were not obtainable.',
		);
	}

	const ranked = hits.sort(compareTextResults);
	return Object.freeze({
		items: Object.freeze(ranked),
		files_considered: candidates.length,
		files_read: filesRead,
		unindexed: outcome.unindexed,
		omitted: Object.freeze(omissions),
		warnings: Object.freeze(warnings),
		// A stop, a lost candidate, or the file ceiling means this scan saw less than the
		// vault holds, so it describes a moment rather than the vault — and must not be
		// cached as if it described the latter.
		complete: stopped === null && unreadable === 0 && !capped,
		...(stopped === 'rate_limit'
			? { retry_after_ms: services.reads.rateLimitOmission().retry_after_ms }
			: {}),
	});
}

/* ------------------------------------------------------------------------- *
 * Building one result
 * ------------------------------------------------------------------------- */

/**
 * Build one result item from the bytes just read.
 *
 * `properties`, `headings`, and the `revision` all come from **this** string, never from the
 * metadata cache — which is what makes the response self-consistent
 * (docs/concurrency.md, "Snapshot consistency"). The cache decided *whether* to read this
 * file; it is never used to describe it.
 */
function itemFor(
	file: VaultFile,
	snapshot: FileSnapshot,
	match: Match,
	filters: SearchFilters,
): TextSearchItem {
	const parsed = parseNote(snapshot.content);

	return Object.freeze({
		path: file.path,
		title: file.basename,
		score: match.score,
		snippet: snippetAround(snapshot.content, match.positions[0] ?? 0).text,
		headings: Object.freeze(parsed.headings.slice(0, MAX_RESULT_HEADINGS).map((heading) => heading.text)),
		...(filters.properties.length === 0
			? {}
			: { properties: requestedProperties(parsed.properties, filters) }),
		updated_at: new Date(snapshot.mtime).toISOString(),
		revision: revisionOf(snapshot.content),
	});
}

/** Exactly the properties the request named, parsed from the bytes read. */
function requestedProperties(
	properties: Readonly<Record<string, unknown>>,
	filters: SearchFilters,
): Readonly<Record<string, unknown>> {
	const wanted: Record<string, unknown> = {};
	for (const property of filters.properties) {
		// A property the note does not have is absent rather than `null`: `properties` is a bag
		// of what the note holds, and inventing a `null` would assert a value it does not.
		if (Object.hasOwn(properties, property.name)) {
			wanted[property.name] = properties[property.name];
		}
	}
	return Object.freeze(wanted);
}

/**
 * A byte-bounded window of `content` around `position`.
 *
 * Cut on a code-point boundary, never mid-character: a 240-byte cut through a multi-byte
 * character puts a replacement character in the middle of an agent's context, which is both
 * wrong and invisible. `for…of` iterates code points, so a surrogate pair is measured — and
 * kept — as one character, and the walk back is byte-budgeted rather than character-counted
 * so a Hebrew or Japanese note gets the same window size a Latin one does.
 *
 * Both ellipses are reserved out of the budget **before** any text is taken, so a snippet can
 * never exceed `maxBytes` because of its own markers.
 *
 * A `position` of 0 — or one past the end of the text — is not an error: a matcher that scored
 * a match without reporting coordinates is a real case, and the caller gets the head of the
 * note rather than no snippet at all.
 */
export function snippetAround(
	content: string,
	position: number,
	maxBytes: number = SNIPPET_MAX_BYTES,
): { readonly text: string; readonly clipped: boolean } {
	const budget = Math.max(0, Math.floor(maxBytes));
	if (content.length === 0 || budget === 0) {
		return { text: '', clipped: content.length > 0 };
	}

	const inner = budget >= 2 * ELLIPSIS_BYTES ? budget - 2 * ELLIPSIS_BYTES : budget;
	const centre = Number.isFinite(position) ? Math.max(0, Math.min(position, content.length)) : 0;

	// Back half the budget from the hit, stopping early at a word boundary when there is one
	// nearby, so the snippet does not open mid-word.
	let start = centre;
	let behind = 0;
	const behindBudget = Math.floor(inner / 2);
	while (start > 0 && behind + 1 <= behindBudget) {
		const previous = content.codePointAt(start - 1);
		if (previous === undefined) {
			break;
		}
		const character = String.fromCodePoint(previous);
		const width = utf8Bytes(character);
		if (behind + width > behindBudget) {
			break;
		}
		behind += width;
		start -= character.length;
		if (isSpace(character)) {
			break;
		}
	}

	let used = 0;
	let end = start;
	while (end < content.length) {
		const codePoint = content.codePointAt(end);
		if (codePoint === undefined) {
			break;
		}
		const character = String.fromCodePoint(codePoint);
		const width = utf8Bytes(character);
		if (used + width > inner) {
			break;
		}
		used += width;
		end += character.length;
	}

	const leading = start > 0 ? ELLIPSIS : '';
	const trailing = end < content.length ? ELLIPSIS : '';
	return Object.freeze({
		text: `${leading}${content.slice(start, end)}${trailing}`,
		clipped: leading.length > 0 || trailing.length > 0,
	});
}

/** Whether a character is whitespace this module treats as a word boundary. */
function isSpace(character: string): boolean {
	return character === ' ' || character === '\t' || character === '\n' || character === '\r';
}
