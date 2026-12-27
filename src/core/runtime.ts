/**
 * The composed runtime: one vault revision, one in-flight limiter, one read budget.
 *
 * `src/adapters/http/runtime.ts` declares the two-method seam `GET /v1/health` reports and
 * ships `NO_RUNTIME` — zero scans, revision zero — with a note that it belongs "in
 * `src/core/` alongside `src/core/ratelimit.ts` when the limiter is composed". This is that
 * module. It exists in core rather than in the adapter for the reason every other thing
 * lives in core: HTTP and MCP must read the same numbers, so the numbers cannot be produced
 * by an adapter.
 *
 * ## The vault revision
 *
 * `docs/internal/concurrency.md` specifies a monotonic counter bumped on any vault change, and search
 * results are cached against it. Nothing implemented it, because in Phase 1 nothing changes
 * the vault — so a counter would have read `0` forever while looking live, which is the
 * `NO_RUNTIME` lie in a different costume. Now that a real `App` is composed, the counter has
 * something to count.
 *
 * It starts at **1**, not 0, and that is deliberate rather than cosmetic:
 *
 * - `0` is the value `NO_RUNTIME` reports. Starting there would make a vault nothing has ever
 *   touched indistinguishable from an app with no runtime composed at all.
 * - The search result cache is keyed on this number, and `src/core/cursor.ts` decodes a
 *   cursor against the revision it was minted under. A revision of 0 is the one value that
 *   means "no revision", so it is not a value a real vault should ever hold.
 *
 * ## Why bumping is not free
 *
 * `bump()` is called on every vault event, and Obsidian emits several for one user action
 * (create often arrives as create plus modify plus rename). Coalescing is therefore not an
 * optimisation — a scan that started against revision 7 must not have its cache entry
 * invalidated by revision 11 for the same single keystroke-save. But coalescing is *not*
 * implemented here either, and the reason is worth stating: this counter's job is cache
 * invalidation and cursor validation, and both are safe when they fire **too often**. A
 * spurious bump costs a rescan. A missed bump costs a stale answer. Only the second is a
 * correctness problem, so the conservative direction is to bump freely. Coalescing is a
 * latency question and belongs where it can be measured.
 *
 * ## One instance per app
 *
 * `createRuntime` is called once per plugin load and the result is shared. Two instances
 * would be two sequences: `in_flight_scans` would report half the truth, and a cursor minted
 * under one revision would be validated against another.
 */

import {
	CONCURRENT_SCANS_GLOBAL,
	CONCURRENT_SCANS_PER_CREDENTIAL,
	FILE_READS_GLOBAL_BURST,
	FILE_READS_GLOBAL_REFILL_PER_SECOND,
	FILE_READS_PER_CREDENTIAL_BURST,
	FILE_READS_PER_CREDENTIAL_REFILL_PER_SECOND,
	IN_FLIGHT_WAIT_MS,
} from './limits.js';
import { InFlightLimiter, RateLimiter, RequestGuard } from './ratelimit.js';

/**
 * The monotonic vault revision.
 *
 * Not a class with a private counter and four methods — one value and one operation is all
 * this is, and every extra member is a way for two callers to read a different number.
 */
export interface VaultRevision {
	/** The current revision. Cheap and synchronous: it is read per request. */
	current(): number;
	/** Advance the revision. Called on every vault change event. */
	bump(): number;
}

/**
 * A counter that starts at 1.
 *
 * `Object.freeze` on the returned object is what makes the closure safe to share: there is
 * no property a caller could reassign, only the two methods, and the counter itself lives in
 * the closure where nothing outside can reach it.
 */
export function createVaultRevision(): VaultRevision {
	let revision = 1;
	return Object.freeze({
		current: (): number => revision,
		bump: (): number => {
			revision += 1;
			return revision;
		},
	});
}

/**
 * What one composed runtime holds.
 *
 * `RuntimeStatus` is structural, so core does not import the adapter's interface to satisfy
 * it — the compatibility is checked at the composition site in `src/main.ts` instead. What
 * core exposes is everything a *service* needs, which is a superset of what health reports.
 */
export interface Runtime {
	/** The revision counter, for the cache key and for cursor validation. */
	readonly revision: VaultRevision;
	/** Scans currently holding a slot, across every credential. */
	inFlightScans(): number;
	/**
	 * The revision a search cache is keyed on, as a bare number.
	 *
	 * A separate method from `revision.current()` rather than only `current`, because the
	 * adapter's `RuntimeStatus` names exactly this pair and `Runtime` is required to satisfy it
	 * structurally. Two spellings of one read is mild duplication that buys a compile-time
	 * check that the composition site really does provide what `/v1/health` reports — the check
	 * is the point.
	 */
	vaultRevision(): number;
	/** In-flight detail per credential, for a diagnostics surface. */
	inFlightStatus(credentialId: string, nowMs: number): {
		readonly globalInFlight: number;
		readonly credentialInFlight: number;
		readonly waitingCredentials: number;
		readonly pendingWaiters: number;
	};
	/**
	 * Admit one request against the read budget and the in-flight cap, in that order.
	 *
	 * **Every vault-wide read goes through here**, and not through the limiter directly, for
	 * the reason `docs/internal/concurrency.md` gives: the two gates have a required order. The slot
	 * is taken first so a queued request is visible as waiting, and released first if the
	 * budget refuses, so a request that is about to fail never holds global concurrency while
	 * it fails. A caller that reached for `rateLimiter` and `inFlight` separately would have
	 * to get that order right on every call site, and one of them eventually would not.
	 */
	admit(options: {
		readonly credentialId: string;
		readonly expectedCost: number;
		readonly deadlineAtMs?: number;
		readonly now: () => number;
		readonly yieldToEventLoop: () => Promise<void>;
	}): Promise<{
		readonly credentialId: string;
		charge(cost?: number): boolean;
		shouldContinue(): boolean;
		stopReason(): 'deadline' | 'rate_limit' | null;
		rateLimitOmission(reads?: number): { readonly reason: 'rate_limit'; readonly retry_after_ms: number };
		retryAfterMs(reads?: number): number;
		release(): void;
	}>;
}

/**
 * Compose the runtime from the published limits.
 *
 * The limits are read from `LIMITS` rather than restated, so `GET /v1/capabilities` and the
 * enforcement cannot disagree — the same reasoning `describeLimits()` in
 * `src/core/limits.ts` records, and the same reason there is exactly one published block.
 *
 * Takes no clock. The limiter and the in-flight cap are both handed `nowMs` by their callers,
 * so constructing them reads nothing and this stays composable at plugin load without a
 * reading leaking into composition.
 */
export function createRuntime(): Runtime {
	const rateLimiter = new RateLimiter({
		perCredential: {
			burst: FILE_READS_PER_CREDENTIAL_BURST,
			refillPerSecond: FILE_READS_PER_CREDENTIAL_REFILL_PER_SECOND,
		},
		global: {
			burst: FILE_READS_GLOBAL_BURST,
			refillPerSecond: FILE_READS_GLOBAL_REFILL_PER_SECOND,
		},
	});

	const inFlight = new InFlightLimiter({
		globalCap: CONCURRENT_SCANS_GLOBAL,
		perCredentialCap: CONCURRENT_SCANS_PER_CREDENTIAL,
		maxWaitMs: IN_FLIGHT_WAIT_MS,
	});

	const guard = new RequestGuard({ limiter: rateLimiter, inFlight });
	const revision = createVaultRevision();

	return Object.freeze({
		revision,

		inFlightScans: (): number => inFlight.globalInFlight(),

		vaultRevision: (): number => revision.current(),

		inFlightStatus: (credentialId: string, nowMs: number) => inFlight.status(credentialId, nowMs),

		admit: (options: Parameters<RequestGuard['admit']>[0]): ReturnType<RequestGuard['admit']> =>
			guard.admit(options),
	});
}