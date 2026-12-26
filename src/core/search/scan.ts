/**
 * What one scan cost, and how it is reported.
 *
 * Both lexical services produce a `meta.scan` block, and docs/search.md defines it once
 * for the whole search surface:
 *
 * ```json
 * "scan": { "files_considered": 5000, "files_read": 187, "pre_filter": "properties.status=active",
 *           "elapsed_ms": 143, "result_cache": "miss" }
 * ```
 *
 * Declared here rather than in either service so `meta.scan` cannot mean two different
 * things depending on which endpoint answered, and so a sibling agent writing the route
 * schemas has one type for both. The byte arithmetic both services charge against is in
 * the same place for the same reason: two copies of `byteCostOf` are two ceilings that
 * can drift, and a ceiling that has drifted is a limit the document states and the code
 * does not apply.
 *
 * ## `files_read` is per request, not per result
 *
 * It counts the reads **this request** performed. A result served from the shared cache
 * reports `0`, because it did read nothing — and reporting the count the original scan
 * made would tell an agent it was throttled when it was not, which is the one thing
 * docs/concurrency.md's "An agent that can see itself being throttled can back off
 * voluntarily" depends on being true. `files_considered` comes from the cached scan
 * instead, so coverage stays visible on a hit.
 *
 * ## `pre_filter` is absent, never null
 *
 * An absent key means "no pre-filter ran, so every markdown file was a candidate" —
 * which is the documented way an agent asks for exactness. `next_cursor` in
 * `src/types.ts` and `relation` in `src/core/budget.ts` made the same call for the same
 * reason: with `exactOptionalPropertyTypes` on, an absent key and a `null` value are
 * different things to a consumer, and `null` invites a caller to treat it as a value to
 * compare.
 *
 * ## REPORTED — two fields the documents do not show
 *
 * `pre_filter_stale` and `unindexed` are additions. The documents say the pre-filter's
 * bounded staleness "is reported in `meta.scan`" (docs/search.md, "Text search") and
 * that a response "reports it in `meta.scan`" (docs/concurrency.md, "Pre-filter before
 * reading anything") without naming a field for it, and the five documented fields
 * cannot carry it: `pre_filter` says *what* was filtered, never *whether the filter was
 * reading a fresh index*. Adding an optional field is additive under AGENTS.md,
 * "Two priorities" ("Adding an optional field is not a breaking change"), so the shape
 * grows rather than the meaning of an existing field bending.
 *
 * - `pre_filter_stale` is `true` whenever a **cache-backed** narrower ran in a text search — a tag or a
 *   property filter — because a cache-backed narrower can miss a file whose frontmatter
 *   changed moments ago. A path-prefix-only pre-filter reads nothing from the cache, so
 *   it is not stale and the field is absent.
 * - `unindexed` counts candidates the metadata cache held **no entry** for, which were
 *   therefore excluded by a tag or property filter. Obsidian indexes every markdown
 *   file at startup, so this is normally `0`; a non-zero value means a file exists that
 *   the filter could not judge.
 *
 * This module imports nothing from `obsidian`, so it is testable without a runtime.
 */

import { ApiError } from '../../errors.js';
import {
	blockingReasons,
	createBudget,
	omitted,
	spend,
	type Budget,
	type OmittedItem,
} from '../budget.js';
import { decodeCursor, encodeCursor } from '../cursor.js';
import { MAX_BYTES_PER_RESPONSE } from '../limits.js';
import type { AbortReason, RateLimitOmission } from '../ratelimit.js';

/* ------------------------------------------------------------------------- *
 * The report
 * ------------------------------------------------------------------------- */

/**
 * Whether the answer came from the shared cache.
 *
 * Reported rather than inferred, because it is the difference between "this request
 * cost one read" and "this request cost five thousand" for a caller deciding whether to
 * send the next question. A cached answer that did not say so would be indistinguishable
 * from a fresh one that happened to be cheap.
 */
export type ResultCacheOutcome = 'hit' | 'miss';

/** `meta.scan`: what one request considered, what it read, and what it returned from. */
export interface ScanReport {
	/** Candidates the pre-filter left, after the published per-request file ceiling. */
	readonly files_considered: number;
	/** Reads this request performed. `0` on a cache hit, and `0` for metadata search. */
	readonly files_read: number;
	/** Notes that matched, on every page together. A lower bound when the search stopped early. */
	readonly files_matched: number;
	/**
	 * Where a text search that stopped early goes on: the same request with this as `resume_at`.
	 * Absent when every candidate was read.
	 */
	readonly resume_at?: string;
	/** How long until the reads that are left are affordable. Absent when they are now. */
	readonly retry_after_ms?: number;
	/**
	 * What the pre-filter narrowed on, in a form an agent can read without parsing
	 * prose: `properties.status=active`, `path_prefix=Projects/`, comma-separated.
	 *
	 * Absent when nothing narrowed the candidate set, which is the "drop the filters for
	 * exactness" case docs/search.md documents.
	 */
	readonly pre_filter?: string;
	/**
	 * `true` when a cache-backed narrower ran, so the answer can miss a file whose
	 * frontmatter changed since Obsidian indexed it. Absent otherwise. See the module
	 * header.
	 */
	readonly pre_filter_stale?: boolean;
	/**
	 * Candidates the metadata cache held no entry for, excluded by a tag or property
	 * filter because there was nothing to judge them against. See the module header.
	 */
	readonly unindexed?: number;
	/**
	 * Wall time this request spent, in milliseconds, from the injected clock.
	 *
	 * Zero on a cache hit is honest rather than flattering: the scan really did take no
	 * time, because there was no scan. A caller pacing itself wants this request's cost,
	 * not the original one's.
	 */
	readonly elapsed_ms: number;
	/** Whether the ranked set came from the shared cache. */
	readonly result_cache: ResultCacheOutcome;
}

/* ------------------------------------------------------------------------- *
 * What a scan produced, before a budget slices it
 * ------------------------------------------------------------------------- */

/**
 * A scan's output: the ranked set, and the facts about how well it covers the vault.
 *
 * This is the value the shared cache stores, and it is the value both services return
 * to their own paging layer. It carries no budget, because **a budget belongs to a
 * request, not to a scan**: the same complete scan answers a 20-item request and a
 * 200-item request, and freezing a page into it would make the cached answer describe
 * whichever caller happened to ask first.
 */
export interface ScannedResult<T> {
	/** Every match, ranked. Sliced by cursor and budget afterwards, never re-ranked. */
	readonly items: readonly T[];
	readonly files_considered: number;
	readonly files_read: number;
	/**
	 * Candidates excluded because the metadata cache held no entry for them. Zero for a
	 * scan with no cache-backed narrower.
	 */
	readonly unindexed: number;
	/**
	 * Everything this scan lost: an unreadable candidate, a mid-scan stop, a file
	 * ceiling. A *page* omission — an item that did not fit, or that a cursor will
	 * return — is added by the paging layer and is not part of this.
	 */
	readonly omitted: readonly OmittedItem[];
	readonly warnings: readonly string[];
	/** The first path this scan did not judge, when it stopped early. Everything before it was judged. */
	readonly resume_at?: string;
	/** How long until the reads that are left are affordable, when they are not now. */
	readonly retry_after_ms?: number;
	/**
	 * Whether the scan saw every candidate.
	 *
	 * `false` when a stop fired or a candidate could not be read. **Only a complete
	 * scan is cached**, and the reason is that incompleteness here is a property of this
	 * moment rather than of the vault: a file that was unreadable thirty seconds ago may
	 * be readable now, and serving the cached answer would keep hiding it until the next
	 * vault change bumped the revision.
	 */
	readonly complete: boolean;
}

/* ------------------------------------------------------------------------- *
 * The read discipline
 * ------------------------------------------------------------------------- */

/**
 * The cooperative read discipline, as a narrow port.
 *
 * Deliberately narrow, and satisfied structurally by `AdmissionHandle` in
 * `src/core/ratelimit.ts`, which is where the mechanism is implemented and tested. Three
 * methods is the whole of it:
 *
 * - `charge()` deducts one read and returns whether the work may proceed. **Charged before**
 *   the read, because a scan spends a unit by attempting a read, not by succeeding at one.
 * - `stopReason()` names which of the two triggers refused, or `null` while work may proceed.
 * - `rateLimitOmission()` publishes the reason and a positive `retry_after_ms`, so the omission
 *   and the hint come from one source instead of being computed twice.
 *
 * None of them throws. A refusal mid-scan is a truncated *result*, and the only thing a search
 * service does with it is name it — which is exactly the distinction `admit()` exists to keep
 * separate: a bucket that is empty when the request **arrives** is `RATE_LIMITED` with no work
 * done, and a bucket that empties **mid-scan** is a partial answer plus a `rate_limit`
 * omission. Discarding useful work with an error would be hostile.
 *
 * It is declared here, once, because both search services charge against it and
 * `src/core/search/metadata.ts` honours only its `deadline` trigger — which is a fact about
 * this port that both services need to be able to read in one place. REPORTED:
 * `src/core/context/service.ts` declares a two-method `ReadBudget` for the same purpose, and
 * this is a third declaration of one idea rather than a shared port, because `context` cannot
 * import from `search` without the layering running backwards.
 */
export interface ScanReadBudget {
	charge(): boolean;
	stopReason(): AbortReason | null;
	/** With the wait until `reads` more are affordable, 0 when they are now. */
	rateLimitOmission(reads?: number): RateLimitOmission;
}

/* ------------------------------------------------------------------------- *
 * Byte arithmetic
 * ------------------------------------------------------------------------- */

/** UTF-8 bytes of one payload value. `String.length` would undercount every non-ASCII note. */
const utf8 = new TextEncoder();

/**
 * What one payload value costs against a byte budget.
 *
 * The **serialised** size, not the in-memory one, because the ceiling exists to bound
 * what an agent's context window receives. JSON is what crosses the wire, so JSON is
 * what is measured; a `…` is three bytes and `properties: {}` is fifteen, and a budget
 * that counted characters would let a response of non-ASCII text overshoot the ceiling
 * it was written to enforce.
 *
 * `JSON.stringify` returning `undefined` (a function, a symbol) becomes `'null'`, so a
 * value with no serialised form still costs something. Nothing this API returns is
 * either, and the substitution is a floor rather than a hole.
 *
 * ## One copy, and it is this one
 *
 * `docs/audit-repository.md` R-011: there were **three**, in this module,
 * `src/adapters/http/routes/note-read.ts`, and `src/core/context/service.ts`, all
 * identical. A header here claimed there was one, which is the failure mode worth naming:
 * three copies of a byte rule is three ceilings that can drift, and the module whose own
 * comment says "two copies are two ceilings" was holding the third. The other two now import
 * this.
 *
 * **What this does not measure.** It measures one value in isolation, so on its own it charges
 * no key names, no braces, and no envelope. That was R-006, and it was fixed at the other end:
 * `chargeEnvelope` in `src/core/envelope.ts` measures the assembled response once, where it
 * exists, rather than making every call site here remember the overhead.
 */
export function byteCostOf(value: unknown): number {
	return utf8.encode(JSON.stringify(value) ?? 'null').byteLength;
}

/**
 * Refuse a `max_response_bytes` above the published ceiling with `RESULT_LIMIT_EXCEEDED`.
 *
 * REPORTED: this used to be a **third** copy of the check, alongside
 * `src/core/context/service.ts` and `src/adapters/http/routes/note-read.ts`, and it
 * was the one that disagreed — answering `correct_request_parameters` where the
 * other two answered `reduce_request_budget`. All three now live in
 * `src/core/budget.ts` as `requireAcceptableByteBudget`, with the majority
 * semantics and one refusal. See `docs/phase-1-issues.md`, F1.
 *
 * Zero is legal — a caller asking for a structurally complete but empty response says
 * so explicitly rather than being given a silent default.
 */

/* ------------------------------------------------------------------------- *
 * Paging
 * ------------------------------------------------------------------------- */

/**
 * The budget and position a page is taken from.
 *
 * `vault_revision` is here rather than looked up, because the cursor is compared with it: a page that continues
 * from before a change carries a warning.
 */
export interface PageRequest {
	readonly max_response_bytes: number;
	readonly max_results: number;
	/** Opaque cursor from a previous page. Absent for the first one. */
	readonly cursor?: string;
	readonly vault_revision: number;
	/**
	 * Fingerprint of the question being paged, minted by the caller and carried into the
	 * cursor so it cannot be replayed against a different one. `R-005` in
	 * `docs/audit-repository.md`: a bare offset silently sliced whatever result set it was
	 * handed, and a short one clamped into an empty page that claimed to be complete.
	 *
	 * The search services pass their existing cache key, which already encodes service,
	 * query, filters and budget, so there is one notion of "the same question" rather than
	 * two. Required rather than optional: an absent fingerprint is the defect.
	 */
	readonly scope: string;
}

/** One page of a ranked set, plus what it cost and where the rest begins. */
export interface Page<T> {
	readonly items: readonly T[];
	readonly budget: Budget;
	readonly omitted: readonly OmittedItem[];
	/** Absent on the last page. `undefined` rather than `null`, see the module header. */
	readonly next_cursor: string | undefined;
	/** Says when the vault changed since the page before. */
	readonly warnings: readonly string[];
}

const VAULT_CHANGED =
	'The vault changed since the page before, so an entry may be missing or appear twice. For an exact list, ask for ' +
	'more at once with max_results instead of paging.';

/**
 * Slice a ranked set into one page, under both budgets.
 *
 * Shared by both search services because the cursor rule is a **contract** rule and two
 * copies of it would be free to disagree about when an item counts as dropped:
 *
 * - **`max_results` reached** — not an omission. The remaining items are on the next page,
 *   addressed by the cursor, so naming them would claim they were lost when they were not.
 * - **the item does not fit the byte budget** — an omission with reason `max_response_bytes` *and* a
 *   cursor pointing at that item, so a caller raising `max_response_bytes` resumes exactly there and a
 *   caller who does not knows precisely which result was too expensive. Nothing is silently
 *   dropped, which is the one answer `ContentMeta`'s derivation of `truncated` makes
 *   impossible to express.
 * - **the set is exhausted** — no cursor, nothing omitted, `truncated: false`.
 *
 * The cursor is minted whenever items remain, **including for `max_results: 0`**, so a caller
 * asking for no items gets an empty page *with* a cursor rather than an empty page and no way
 * to learn there was anything there.
 *
 * `T` is constrained to something with a `path` because that is what `OmittedItem` names.
 * Every result item in this API has one, and an omission list that could not say which result
 * it was about would not be an omission list.
 *
 * @throws ApiError `INVALID_ARGUMENT` for a malformed cursor, a cursor from another vault
 * revision, or a negative or fractional budget. `decodeCursor` and `createBudget` own those
 * messages.
 */
export function takePage<T extends { readonly path: string }>(
	items: readonly T[],
	request: PageRequest,
): Page<T> {
	return pageOf(items, request, ({ path }) => path);
}

/** `takePage` for things that are not files. `nameOf` is how an item that did not fit is named. */
export function pageOf<T>(items: readonly T[], request: PageRequest, nameOf: (item: T) => string): Page<T> {
	let budget = createBudget(request.max_response_bytes, request.max_results);
	const cursor = request.cursor === undefined ? undefined : decodeCursor(request.cursor, request.scope);
	const offset = cursor?.offset ?? 0;

	const taken: T[] = [];
	const omissions: OmittedItem[] = [];
	let next = Math.min(offset, items.length);

	for (let index = offset; index < items.length; index += 1) {
		const item = items[index];
		if (item === undefined) {
			break;
		}
		if (taken.length >= request.max_results) {
			next = index;
			break;
		}
		const cost = byteCostOf(item);
		const blocked = blockingReasons(budget, cost, 1);
		if (blocked.length > 0) {
			// `max_results` cannot be the blocker here — the loop bound above already refused
			// that — so this is a byte refusal, and `max_response_bytes` is the honest reason to name.
			omissions.push(omitted(nameOf(item), blocked.includes('max_bytes') ? 'max_bytes' : 'max_items'));
			// Alone on the page, it would be the next page too, and the one after. It is named, so move past it.
			next = taken.length === 0 ? index + 1 : index;
			break;
		}
		budget = spend(budget, cost, 1);
		taken.push(item);
		next = index + 1;
	}

	const more = next < items.length;
	return Object.freeze({
		items: Object.freeze(taken),
		budget,
		omitted: Object.freeze(omissions),
		next_cursor:
			more === true
				? encodeCursor({ offset: next, vaultRevision: request.vault_revision, scope: request.scope })
				: undefined,
		warnings: Object.freeze(cursor === undefined || cursor.vaultRevision === request.vault_revision ? [] : [VAULT_CHANGED]),
	});
}

/* ------------------------------------------------------------------------- *
 * Assembling a report
 * ------------------------------------------------------------------------- */

/**
 * Build a `ScanReport` from a scan and this request's own facts.
 *
 * A function rather than four call sites, because the five documented fields and the two
 * additions have to travel together and a route that builds this object by hand will
 * eventually drop one.
 */
export function scanReport(scan: {
	readonly files_considered: number;
	readonly files_read: number;
	readonly files_matched: number;
	readonly resume_at?: string | undefined;
	readonly retry_after_ms?: number | undefined;
	readonly unindexed: number;
	readonly elapsed_ms: number;
	readonly result_cache: ResultCacheOutcome;
	/** Absent when no pre-filter ran, or when it narrowed on nothing cache-backed. */
	readonly pre_filter?: string | null;
	/** Present and `true` only when a cache-backed narrower ran. */
	readonly pre_filter_stale?: boolean;
}): ScanReport {
	const stale = scan.pre_filter_stale;
	const preFilter = scan.pre_filter;
	return {
		files_considered: scan.files_considered,
		files_read: scan.files_read,
		files_matched: scan.files_matched,
		...(scan.resume_at === undefined ? {} : { resume_at: scan.resume_at }),
		...(scan.retry_after_ms === undefined ? {} : { retry_after_ms: scan.retry_after_ms }),
		...(preFilter === undefined || preFilter === null ? {} : { pre_filter: preFilter }),
		...(stale === true ? { pre_filter_stale: true } : {}),
		...(scan.unindexed > 0 ? { unindexed: scan.unindexed } : {}),
		elapsed_ms: scan.elapsed_ms,
		result_cache: scan.result_cache,
	};
}
