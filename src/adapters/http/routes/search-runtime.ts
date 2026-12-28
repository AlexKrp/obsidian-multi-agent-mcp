/**
 * The seam the search routes need that a note read does not.
 *
 * ## Why this is one object and not four services on `AppServices`
 *
 * Search needs a matcher, a shared result cache per service, and per-request admission. Those are
 * four dependencies that exist *only* for search, and they are composed together in
 * `src/main.ts` from the same limits and the same runtime. Exposing them as four optional members
 * of `AppServices` would mean four defaults to keep honest and four places for a caller to compose
 * half of them; one member with one `null` default has the same honesty and one composition site.
 *
 * The default is `null`, not an object of stand-ins, for the reason `requireVault` uses: a port
 * answering "nothing found" or "no cache" would turn a missing composition into a plausible-looking
 * answer. A search route reached with no runtime composed is a server fault, and
 * `requireSearchRuntime` says so loudly instead.
 *
 * ## Admission is here rather than in the app's `runtime`
 *
 * `AppServices.runtime` is the two-method seam `GET /v1/health` reports — an in-flight count and a
 * vault revision, both read per request. Search needs something strictly larger: a *handle* that
 * holds a slot for the duration of one scan and can be released. Widening `RuntimeStatus` to carry
 * it would put admission machinery into the shape a health response is typed against, and `health`
 * would then be able to observe a half-released slot. Separate seams, separate reasons.
 *
 * ## No `obsidian` import
 *
 * The matcher arrives as a `TextMatcher`, which core declares. This module names no Obsidian type,
 * so the whole thing bundles and tests with no editor running.
 */

import { ApiError } from '../../../errors.js';
import type { RateLimitOmission } from '../../../core/ratelimit.js';
import type { TextMatcher } from '../../../core/search/matcher.js';
import type { ResultCache } from '../../../core/search/cache.js';
import type { ScannedResult } from '../../../core/search/scan.js';
import type { TextSearchItem } from '../../../core/search/text.js';
import type { MetadataSearchItem } from '../../../core/search/metadata.js';

/** A held admission: what one scan charges against, and how it reports being stopped. */
export interface SearchAdmission {
	charge(cost?: number): boolean;
	stopReason(): 'deadline' | 'rate_limit' | null;
	rateLimitOmission(reads?: number): RateLimitOmission;
	release(): void;
}

/** What one admission attempt needs. Mirrors core's `AdmissionOptions` without importing it. */
export interface AdmissionRequest {
	readonly credentialId: string;
	/** File reads the caller expects to spend, charged on arrival rather than per read. */
	readonly expectedCost: number;
	/** Absolute deadline from the check chain, or null for none. */
	readonly deadlineAtMs: number | null;
	readonly now: () => number;
	readonly yieldToEventLoop: () => Promise<void>;
}

/**
 * Everything the search routes need from the host, other than the vault.
 *
 * The two caches are separate members rather than one because they hold differently-typed values.
 * A single cache of `unknown` would need a cast at every read, and a cast is exactly where a
 * text result ends up being rendered with a metadata field's rules.
 */
export interface SearchRuntime {
	/** The lexical matcher. `createObsidianMatcher()` in a real install. */
	readonly matcher: TextMatcher;
	readonly textCache: ResultCache<ScannedResult<TextSearchItem>>;
	readonly metadataCache: ResultCache<ScannedResult<MetadataSearchItem>>;
	/**
	 * Take an in-flight slot and charge the read budget, or throw `RATE_LIMITED`.
	 *
	 * **Once per request, before any vault access.** `docs/internal/concurrency.md` separates the two
	 * failure shapes and this is where they part: a bucket empty when the request *arrives* is
	 * `RATE_LIMITED` with no work done, while a bucket that empties *mid-scan* is a partial answer
	 * plus a `rate_limit` omission. Discarding useful work with an error would be hostile, so
	 * nothing after this point throws `RATE_LIMITED`.
	 */
	admit(request: AdmissionRequest): Promise<SearchAdmission>;
	/** A pause on a timer, for a wait in a loop. `yieldToEventLoop` has no delay and would keep the CPU busy. */
	readonly pause: () => Promise<void>;
}

/**
 * The search runtime, or a loud internal error naming the missing composition.
 *
 * @throws ApiError `INTERNAL_ERROR` when none is composed.
 */
export function requireSearchRuntime(search: SearchRuntime | null): SearchRuntime {
	if (search === null) {
		throw new ApiError(
			'INTERNAL_ERROR',
			'No search runtime is composed into this app, so no search request can be served.',
			{ retryable: false },
		);
	}
	return search;
}

/**
 * Admit one search request, preserving the refusal the runtime produced.
 *
 * Narrow and deliberately thin: `RequestGuard.admit` already throws `RATE_LIMITED` with a positive
 * `retry_after_ms` and a recovery hint, so the only job here is to make sure that error reaches the
 * caller intact and that a *different* fault is not mislabelled as a rate limit. Telling an agent
 * to retry a request that cannot succeed is worse than a 500.
 */
export async function admitSearch(
	runtime: SearchRuntime,
	request: AdmissionRequest,
): Promise<SearchAdmission> {
	try {
		return await runtime.admit(request);
	} catch (error: unknown) {
		if (error instanceof ApiError && error.code === 'RATE_LIMITED') {
			throw error;
		}
		throw new ApiError('INTERNAL_ERROR', 'This request could not be admitted for service.', {
			retryable: true,
			cause: error,
		});
	}
}

/**
 * The slice of the composed services an admission needs.
 *
 * Declared structurally rather than imported from `app.ts` so this module keeps no
 * edge toward the composition root, which imports the routes that import this.
 */
export interface AdmissionClock {
	now(): number;
}

export interface AdmissionServices {
	readonly search: SearchRuntime | null;
	readonly environment: AdmissionClock;
	readonly yieldToEventLoop: () => Promise<void>;
}

/**
 * Admit one vault read, or refuse it with `RATE_LIMITED`.
 *
 * ## Why the note routes need this
 *
 * `docs/internal/audit-hono-http.md` HTTP-002 recorded that only the two search routes and
 * `POST /v1/context` took admission, so the note routes reached the vault with no
 * per-credential budget, no in-flight cap, and no deadline. That matters more than
 * the missing rate limit: `GET /v1/note/links` materialises a copy of the whole
 * link graph, and nothing bounded how many such requests ran at once on the one
 * event loop the user is typing in.
 *
 * `GET /v1/audit` is deliberately **not** admitted. It reads the in-memory journal,
 * costs no file reads, and charging a caller budget for work that costs nothing
 * would make the published `per_credential` figure a worse promise, not a better
 * one. Its route already documents why it declares no 429.
 *
 * One admission, not one per file read: a note read touches one note, so the
 * arrival cost is the whole cost, and a request that empties its bucket *mid*
 * read cannot be half-answered anyway.
 *
 * The caller must `release()` the returned admission in a `finally`: a slot nobody
 * gives back refuses every later read by the same credential.
 *
 * @throws ApiError `RATE_LIMITED` when the budget or the cap refuses on arrival,
 * or `INTERNAL_ERROR` when no runtime is composed.
 */
export async function admitVaultRead(
	services: AdmissionServices,
	credentialId: string,
	deadlineAtMs: number | null,
): Promise<SearchAdmission> {
	return await admitSearch(requireSearchRuntime(services.search), {
		credentialId,
		expectedCost: 1,
		// Null and absent both mean "no deadline", and the two are different types at the
		// edge in `src/main.ts` — here the request type accepts null directly, so no
		// conversion is needed and none is done.
		deadlineAtMs,
		now: () => services.environment.now(),
		yieldToEventLoop: () => services.yieldToEventLoop(),
	});
}

/** `ScanReadBudget`, projected from an admitted handle. Both search services charge against it. */
export function scanBudgetFrom(admission: SearchAdmission): {
	charge(): boolean;
	stopReason(): 'deadline' | 'rate_limit' | null;
	rateLimitOmission(reads?: number): RateLimitOmission;
} {
	return {
		charge: () => admission.charge(),
		stopReason: () => admission.stopReason(),
		rateLimitOmission: (reads) => admission.rateLimitOmission(reads),
	};
}