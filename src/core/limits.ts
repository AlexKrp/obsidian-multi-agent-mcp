/**
 * The published limits, as code.
 *
 * `GET /v1/capabilities` must report these so an agent can pace itself instead of
 * discovering a limit by hitting it, and the same numbers must bound request
 * validation, the rate limiter, and the scanner's in-flight cap. Those are three
 * different call sites, and a limit stated in three places is a limit that will
 * eventually disagree with itself — an agent told it may send 2000 file reads
 * and then cut off at 1500 has learned that this API lies. So there is exactly
 * one declaration here, and everything reads from it.
 *
 * Every value comes from docs/internal/api-contract.md, "Capabilities and discovery", and
 * docs/internal/concurrency.md, "Published limits" and "Concurrency and yielding". The
 * unit test asserts each number individually, so changing one is a deliberate and
 * visible edit rather than an accident.
 *
 * These are *published* limits, which is a stronger commitment than an internal
 * constant: an agent may plan against them, so raising one is a breaking change
 * for that planning and lowering one is a behaviour change agents will notice.
 *
 * The field named `global` is the process-wide bucket, in the vocabulary both
 * documents use for it. `obsidianmd/no-global-this` flags the interface member as
 * a warning; that rule is about *reading* the JavaScript global object for popout
 * compatibility, and nothing in this module does. The warning is left visible
 * rather than suppressed, because a rule this repository does not disable is
 * worth keeping honest.
 *
 * This module imports nothing at all, including not `obsidian`, so it can be
 * used by core, by either adapter, and by a unit test without a runtime.
 */

/** A token bucket: capacity, plus how fast it refills. */
export interface TokenBucketLimits {
	readonly burst: number;
	readonly refill_per_second: number;
}

/**
 * The file-read buckets.
 *
 * ## A deliberately noted, deliberately unimplemented rule
 *
 * docs/internal/concurrency.md, "File-read budgets": a `cachedRead` that hits memory is
 * charged the same as one that hits disk, because per-file cache state is not
 * cheaply knowable. It is **not** implemented or configured here, because charging
 * is the rate limiter's job and this module only publishes numbers — a flag in
 * this file would imply the rule could be switched off, and it must not be.
 *
 * It is recorded rather than left for a caller to rediscover, because it looks
 * like a bug from the outside: an agent charged twice for a memory hit will
 * otherwise conclude the accounting is wrong. The direction is the point — since
 * the global bucket is the freeze protection, overcounting is conservative in the
 * safe direction, and charging accurately to save a fraction of a disk-avoiding
 * read would weaken the only control that stops the editor freezing.
 */
export interface FileReadLimits {
	readonly per_credential: TokenBucketLimits;
	readonly global: TokenBucketLimits;
}

/**
 * The in-flight scan caps.
 *
 * Two numbers, deliberately separate, because they defend against different
 * things: the per-credential cap stops one agent from monopolising the editor,
 * and the global cap stops ten cooperating agents from doing so together.
 *
 * ## Documented ambiguity, recorded rather than resolved
 *
 * docs/internal/api-contract.md and docs/internal/concurrency.md both *publish* a single flat
 * `"concurrent_scans": 1`, while docs/internal/concurrency.md, "Concurrency and yielding",
 * *specifies* two limits: "a global in-flight cap (3 concurrent scans) plus a
 * per-credential cap of 1".
 *
 * Those two statements cannot both be the whole truth of a field called
 * `concurrent_scans`, and a flat `1` understates what the system actually allows,
 * because a single agent is still bounded by the global cap of 3. So the values
 * are published here as two named fields rather than one ambiguous one:
 *
 * | Field | Value | Source |
 * | --- | --- | --- |
 * | `concurrent_scans.per_credential` | 1 | docs/internal/concurrency.md, "Concurrency and yielding" |
 * | `concurrent_scans.global` | 3 | docs/internal/concurrency.md, "Concurrency and yielding" |
 *
 * The flat `1` in the capabilities examples of both documents is the
 * per-credential cap, which is the number a single agent actually experiences.
 * Neither document is edited here: the wire shape of `limits` belongs to the
 * capabilities route, and the orchestrator reconciles the prose when it lands.
 */
export interface ConcurrentScanLimits {
	readonly per_credential: number;
	readonly global: number;
}

/**
 * The request deadline.
 *
 * `default` is what a caller gets when it asks for nothing; `ceiling` is the
 * most it may ever ask for, and a larger request is clamped rather than honoured,
 * because a deadline exists to bound the user's event loop, not to be negotiated
 * per request.
 */
export interface RequestDeadlineLimits {
	readonly default: number;
	readonly ceiling: number;
}

export interface PublishedLimits {
	readonly max_files_per_request: number;
	readonly max_bytes_per_response: number;
	/**
	 * Most indexed link rows the inbound walk may visit, which is what `max_inbound_rows`
	 * defaults to.
	 *
	 * Published under its own name. It used to reuse `max_files_per_request`, and kept that
	 * value of 2,000 until a default note read lost its backlink count in any larger vault.
	 * The snapshot copies the whole link table before the walk starts, and the walk adds about
	 * an eighth of that cost, so a low default saved almost nothing. The two are not one limit:
	 * `max_files_per_request` bounds **file reads**, and this walk reads none — it iterates
	 * `metadataCache.resolvedLinks`, which is already in memory, at one map lookup per row. An
	 * agent reading `max_files_per_request` and `max_inbound_rows` was reading the same number
	 * under two names that describe different operations, and could not tell whether raising one
	 * raised the other.
	 *
	 * **Not the same bound as `/v1/context`'s neighbour cap.** A neighbour costs an `mtime` stat —
	 * real I/O — so only 200 are considered. This one costs a map lookup, so
	 * its cap is a guard on the request's own event loop rather than on I/O, and it is already
	 * bounded twice over by `request_deadline_ms` and `concurrent_scans`. That is why this is a
	 * published default and **not** a ceiling: no request is refused for exceeding it, and none
	 * should be. See [phase-1-issues.md](../docs/internal/phase-1-issues.md) F13.
	 */
	readonly max_link_rows_walked: number;
	/**
	 * Most bytes one request **body** may carry.
	 *
	 * Published rather than kept as a private constant because `errors.ts` documents
	 * `FILE_TOO_LARGE` as the answer when "the request's payload exceeds a ceiling the contract
	 * publishes". A ceiling an agent cannot read is a ceiling it cannot pace itself against, and
   * this one exists because `docs/internal/security.md` requires a real per-route body cap — the reference
	 * project registered a catch-all parser that would buffer any unmatched content type up to
	 * 256 MiB, which is a memory-exhaustion vector for any authenticated client.
	 *
	 * Far below `max_bytes_per_response`, and deliberately so: a request body carries a query and
	 * filters, not content. Anything larger is a caller sending something this API does not accept,
	 * and refusing it early is cheaper than parsing it.
	 */
	readonly max_request_body_bytes: number;
	readonly max_change_body_bytes: number;
	readonly file_reads: FileReadLimits;
	readonly concurrent_scans: ConcurrentScanLimits;
	readonly request_deadline_ms: RequestDeadlineLimits;
	readonly in_flight_wait_ms: number;
}

/**
 * Recursively freeze a value, so a published limit cannot be mutated at runtime.
 * Deep because the interesting limits are nested three levels down, and a shallow
 * freeze would leave `file_reads.global.burst` writable.
 */
function deepFreeze<T>(value: T): T {
	if (typeof value === 'object' && value !== null) {
		for (const inner of Object.values(value as Record<string, unknown>)) {
			deepFreeze(inner);
		}
		Object.freeze(value);
	}
	return value;
}

/**
 * Every published limit.
 *
 * `as const` keeps the literal types, so `LIMITS.max_bytes_per_response` is the
 * type `50000`; `satisfies PublishedLimits` makes the shape checked rather than
 * inferred, so a renamed key, a missing key, or a string where a number belongs
 * fails to compile. The object is deep-frozen: a limit that a caller can mutate at
 * runtime is no longer a published limit.
 */
export const LIMITS = deepFreeze({
	/** Most files one request may read. Bounds a single scan's blast radius. */
	max_files_per_request: 2000,
	/** Most bytes one response may carry. The context-window budget ceiling. */
	max_bytes_per_response: 50000,
	/** Most indexed link rows the inbound walk may visit. A default, not a ceiling. */
	max_link_rows_walked: 50000,
	/**
	 * Most bytes one request body may carry. Small on purpose: outside /v1/changes a body
	 * holds a query and filters, never note content.
	 */
	max_request_body_bytes: 16384,
	/** Most bytes a /v1/changes body may carry. It holds note text: about five times the largest response. */
	max_change_body_bytes: 262144,
	/**
	 * File reads, not requests, are the unit of cost: one search touches thousands
	 * of files and one health check touches none. The global bucket is the control
	 * that protects the editor — per-credential limits alone would allow ten agents
	 * to burst 20,000 reads between them.
	 */
	file_reads: {
		per_credential: { burst: 2000, refill_per_second: 500 },
		global: { burst: 10000, refill_per_second: 2000 },
	},
	concurrent_scans: {
		per_credential: 1,
		global: 3,
	},
	request_deadline_ms: {
		default: 5000,
		ceiling: 30000,
	},
	/**
	 * How long a request waits for an in-flight slot before failing with
	 * `RATE_LIMITED`. Queueing is not the default: a long invisible queue is
	 * indistinguishable from a hang, which is the failure it was meant to prevent.
	 */
	in_flight_wait_ms: 2000,
} as const satisfies PublishedLimits);

export const MAX_FILES_PER_REQUEST = LIMITS.max_files_per_request;
export const MAX_BYTES_PER_RESPONSE = LIMITS.max_bytes_per_response;
export const MAX_LINK_ROWS_WALKED = LIMITS.max_link_rows_walked;
export const MAX_REQUEST_BODY_BYTES = LIMITS.max_request_body_bytes;
export const MAX_CHANGE_BODY_BYTES = LIMITS.max_change_body_bytes;

export const FILE_READS_PER_CREDENTIAL_BURST = LIMITS.file_reads.per_credential.burst;
export const FILE_READS_PER_CREDENTIAL_REFILL_PER_SECOND =
	LIMITS.file_reads.per_credential.refill_per_second;
export const FILE_READS_GLOBAL_BURST = LIMITS.file_reads.global.burst;
export const FILE_READS_GLOBAL_REFILL_PER_SECOND = LIMITS.file_reads.global.refill_per_second;

export const CONCURRENT_SCANS_PER_CREDENTIAL = LIMITS.concurrent_scans.per_credential;
export const CONCURRENT_SCANS_GLOBAL = LIMITS.concurrent_scans.global;

export const REQUEST_DEADLINE_MS_DEFAULT = LIMITS.request_deadline_ms.default;
export const REQUEST_DEADLINE_MS_CEILING = LIMITS.request_deadline_ms.ceiling;

export const IN_FLIGHT_WAIT_MS = LIMITS.in_flight_wait_ms;