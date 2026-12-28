/**
 * Read-path resource control: the per-credential file-read budget, the global
 * circuit breaker, the in-flight cap, and the fair queue that keeps all three
 * honest.
 *
 * WHY THIS IS IN CORE, NOT IN AN ADAPTER
 * Limits that key on `credential_id` must be drawn by HTTP and MCP alike.
 * If limiting lived in a route handler, an agent could escape its entire budget
 * by switching transports, which would make the cap fiction. See
 * docs/internal/concurrency.md, "Fairness", and docs/internal/architecture.md.
 *
 * WHY THE GLOBAL BUCKET EXISTS
 * Per-credential limits alone would let ten agents burst 10 x the per-credential
 * allowance, and lexical search is a bulk read in disguise — Obsidian has no
 * `Vault.search()`, so one search over a 5,000-note vault is up to 5,000 file
 * reads on the single event loop the user is typing on. The global bucket is
 * the anti-freeze guarantee, so it is never evicted, never per-credential, and
 * a refused admission is never allowed to drain it: an agent that is turned
 * away must not cost the other nine.
 *
 * WHY TWO SIGNALS AND NOT ONE
 * docs/internal/concurrency.md, "Accounting happens during work":
 *
 *   - budget empty when the request ARRIVES -> reject with `RATE_LIMITED`
 *     before any work happens. `admit()` throws.
 *   - budget empties MID-SCAN -> return the work already done, labelled
 *     `truncated: true` with an `omitted` reason of `rate_limit`. Discarding
 *     useful work with a 429 would be hostile, so the mid-scan path is a
 *     boolean query (`canContinue`) that never throws.
 *
 * WHY THERE IS NO CLOCK IN HERE
 * Every entry point takes the current time as a plain `nowMs` number, so the
 * whole module is deterministic and testable without timers. A hidden
 * `Date.now()` would make refill arithmetic untestable and would put an
 * ambient authority in the one place the swarm depends on.
 */

import { ApiError } from '../errors.js';

/* ------------------------------------------------------------------------- *
 * Constants
 * ------------------------------------------------------------------------- */

/**
 * The credential id every unauthenticated caller shares.
 *
 * Until credentials exist there is no id to divide the swarm by, so an
 * anonymous caller must land in exactly one bucket. It is a named constant
 * rather than a fresh id per call: a per-call id would hand every anonymous
 * request a pristine budget, which is precisely the escape this module exists
 * to close. Ten anonymous callers sharing one honest bucket is the safe
 * direction. Minted credential ids are `cred_`-prefixed, so this sentinel is
 * not a value the settings UI can issue.
 */
export const ANONYMOUS_CREDENTIAL_ID = 'anonymous';

/** The omission reason the API contract fixes for a mid-scan budget stop. */
export const RATE_LIMIT_OMISSION_REASON = 'rate_limit';

/**
 * Upper bound on any `retry_after` this module reports. A hint beyond the
 * request deadline ceiling is not actionable, so it is clamped rather than
 * handed to an agent as a promise it cannot keep.
 */
const MAX_RETRY_AFTER_MS = 30_000;

/**
 * Reported when a wait budget is already spent. The real wait until a slot
 * frees is unknowable, so the hint is a short conservative probe — positive,
 * and honest about being a probe rather than a prediction.
 */
const SPENT_WAIT_RETRY_MS = 250;

/** Which pool refused the work. Both are `RATE_LIMITED`; they need different remedies. */
export type LimitScope = 'credential_budget' | 'global_budget' | 'in_flight_cap';

/** What the caller was spending: file reads, or a concurrency slot. */
export type LimitKind = 'file_reads' | 'concurrent_scans';

/** Truncation metadata for a mid-scan stop. Named, never guessed at. */
export interface RateLimitOmission {
	readonly reason: typeof RATE_LIMIT_OMISSION_REASON;
	readonly retry_after_ms: number;
}

/** The two triggers of the single cooperative-abort mechanism. */
export type AbortReason = 'deadline' | 'rate_limit';

function clampRetryAfter(ms: number): number {
	if (!Number.isFinite(ms)) {
		return MAX_RETRY_AFTER_MS;
	}
	return Math.min(MAX_RETRY_AFTER_MS, Math.max(1, Math.ceil(ms)));
}

/**
 * Build the one typed refusal this module emits.
 *
 * Always `retryable: true` and always a recovery hint carrying a positive
 * `retry_after_ms`: a budget that refills is a condition an agent can wait out
 * and act on, so it must never be reported as a dead end.
 */
function rateLimited(
	message: string,
	scope: LimitScope,
	kind: LimitKind,
	retryAfterMs: number,
): ApiError {
	const retry = clampRetryAfter(retryAfterMs);
	return new ApiError('RATE_LIMITED', message, {
		retryable: true,
		recovery: {
			action: 'retry_after_delay',
			parameters: { retry_after_ms: retry, limit: kind, scope },
		},
		details: { limit: kind, scope, retry_after_ms: retry },
	});
}

function assertFinite(name: string, value: number): void {
	if (!Number.isFinite(value)) {
		throw new RangeError(`${name} must be a finite number, received ${String(value)}.`);
	}
}

/** Cost is an internal quantity, so a bad one is a programming error, not an agent error. */
function assertCost(cost: number): void {
	assertFinite('cost', cost);
	if (cost < 0) {
		throw new RangeError(`cost must not be negative, received ${String(cost)}.`);
	}
}

function assertCredentialId(credentialId: string): void {
	if (credentialId.length === 0) {
		throw new RangeError('credentialId must not be empty.');
	}
}

/** `+Infinity` is the legitimate "no wait budget" value, so only NaN is rejected. */
function assertDeadline(deadlineMs: number): void {
	if (Number.isNaN(deadlineMs)) {
		throw new RangeError('deadlineMs must be a number, received NaN.');
	}
}

/* ------------------------------------------------------------------------- *
 * Token bucket
 * ------------------------------------------------------------------------- */

export interface TokenBucketConfig {
	/** Maximum tokens held, and therefore the burst allowance from empty. */
	readonly burst: number;
	/** Tokens returned per second while the bucket is not already full. */
	readonly refillPerSecond: number;
}

/**
 * A token bucket with an injected clock.
 *
 * Refill is computed from elapsed time and is clamped to the burst capacity, so
 * an idle bucket cannot bank unbounded credit. Without that clamp a single
 * quiet minute would buy a caller a budget far larger than the documented
 * burst, and the published limits would be a description of the resting state
 * rather than of the worst case.
 *
 * The clock is passed in on every call rather than read: this is the only way
 * the refill arithmetic is testable.
 */
export class TokenBucket {
	readonly burst: number;
	readonly refillPerSecond: number;

	private tokens: number;
	/** `null` until the first observation, at which point the bucket is full. */
	private lastRefillMs: number | null = null;

	constructor(config: TokenBucketConfig) {
		assertFinite('burst', config.burst);
		assertFinite('refillPerSecond', config.refillPerSecond);
		if (config.burst < 0) {
			throw new RangeError(`burst must not be negative, received ${String(config.burst)}.`);
		}
		if (config.refillPerSecond < 0) {
			throw new RangeError(
				`refillPerSecond must not be negative, received ${String(config.refillPerSecond)}.`,
			);
		}
		this.burst = config.burst;
		this.refillPerSecond = config.refillPerSecond;
		this.tokens = config.burst;
	}

	/** Non-destructive check: what this bucket could pay right now. */
	has(cost: number, nowMs: number): boolean {
		assertCost(cost);
		this.refill(nowMs);
		return this.tokens >= cost;
	}

	/** Deduct if affordable. A failed attempt deducts nothing, never partially. */
	tryRemove(cost: number, nowMs: number): boolean {
		if (!this.has(cost, nowMs)) {
			return false;
		}
		this.tokens -= cost;
		return true;
	}

	/** Tokens currently available, after applying refill due at `nowMs`. */
	available(nowMs: number): number {
		this.refill(nowMs);
		return this.tokens;
	}

	/**
	 * Milliseconds until `cost` tokens are affordable. Zero when affordable
	 * now; always positive otherwise.
	 */
	retryAfterMs(cost: number, nowMs: number): number {
		assertCost(cost);
		this.refill(nowMs);
		if (cost <= this.tokens) {
			return 0;
		}
		if (this.refillPerSecond <= 0) {
			// Nothing will ever refill. The bucket is not a rate limit at all, so
			// the honest answer is the clamp rather than Infinity.
			return MAX_RETRY_AFTER_MS;
		}
		return clampRetryAfter(((cost - this.tokens) / this.refillPerSecond) * 1000);
	}

	private refill(nowMs: number): void {
		assertFinite('nowMs', nowMs);
		if (this.lastRefillMs === null) {
			this.lastRefillMs = nowMs;
			return;
		}
		// A clock that steps backwards grants nothing and is not believed about
		// recency either, so neither refill nor credit follows it.
		if (nowMs <= this.lastRefillMs) {
			return;
		}
		const elapsedMs = nowMs - this.lastRefillMs;
		this.lastRefillMs = nowMs;
		const replenished = (elapsedMs / 1000) * this.refillPerSecond;
		this.tokens = Math.min(this.burst, this.tokens + replenished);
	}
}

/* ------------------------------------------------------------------------- *
 * Fair queue
 * ------------------------------------------------------------------------- */

interface FairLane {
	pending: number;
	deadlineMs: number;
}

/**
 * Round-robin service order across credentials.
 *
 * A first-come-first-served pool lets whoever asks first take every slot while
 * the others starve, and an agent can reason about neither that nor a timeout.
 * Rotating a lane to the back only when it is actually served bounds the gap
 * between any two services of the same credential by the number of lanes, so
 * no credential can be overtaken indefinitely.
 *
 * Pure and inspectable: no timers, no ambient clock, and `take` returns the
 * credential to serve. It is deliberately independent of the limiter so the
 * ordering guarantee can be driven and asserted on its own.
 *
 * Expiry is evaluated lazily on every operation, so correctness never depends
 * on a sweeper running and a stalled timer cannot wedge the queue.
 */
export class FairQueue {
	/** Lane identifiers in service order. Map insertion order is the rotation. */
	private readonly order: string[] = [];
	private readonly lanes = new Map<string, FairLane>();

	/**
	 * Add one turn for `credentialId`. Returns its resulting depth. An existing
	 * lane keeps the earliest deadline, so re-enqueuing cannot extend a wait.
	 */
	enqueue(credentialId: string, deadlineMs = Number.POSITIVE_INFINITY): number {
		assertDeadline(deadlineMs);
		const lane = this.lanes.get(credentialId);
		if (lane === undefined) {
			this.lanes.set(credentialId, { pending: 1, deadlineMs });
			this.order.push(credentialId);
			return 1;
		}
		lane.pending += 1;
		lane.deadlineMs = Math.min(lane.deadlineMs, deadlineMs);
		return lane.pending;
	}

	/** The credential entitled to the next service, or `undefined` when idle. */
	peek(nowMs: number): string | undefined {
		this.pruneExpired(nowMs);
		return this.order[0];
	}

	/** Serve one turn, rotating the served lane to the back of the rotation. */
	take(nowMs: number): string | undefined {
		this.pruneExpired(nowMs);
		const head = this.order.shift();
		if (head === undefined) {
			return undefined;
		}
		const lane = this.lanes.get(head);
		if (lane === undefined) {
			return head;
		}
		lane.pending -= 1;
		if (lane.pending <= 0) {
			this.lanes.delete(head);
		} else {
			this.order.push(head);
		}
		return head;
	}

	/** Drop every pending turn for one credential. Used when a wait is abandoned. */
	remove(credentialId: string): boolean {
		const lane = this.lanes.get(credentialId);
		if (lane === undefined) {
			return false;
		}
		this.lanes.delete(credentialId);
		const at = this.order.indexOf(credentialId);
		if (at >= 0) {
			this.order.splice(at, 1);
		}
		return true;
	}

	depth(credentialId: string, nowMs: number): number {
		this.pruneExpired(nowMs);
		return this.lanes.get(credentialId)?.pending ?? 0;
	}

	/** Total turns queued across every credential. */
	pendingCount(nowMs: number): number {
		this.pruneExpired(nowMs);
		let total = 0;
		for (const lane of this.lanes.values()) {
			total += lane.pending;
		}
		return total;
	}

	/** Distinct credentials with at least one pending turn. */
	laneCount(nowMs: number): number {
		this.pruneExpired(nowMs);
		return this.lanes.size;
	}

	isEmpty(nowMs: number): boolean {
		return this.pendingCount(nowMs) === 0;
	}

	/** Current rotation, oldest first. A copy, so callers cannot mutate the queue. */
	rotation(nowMs: number): readonly string[] {
		this.pruneExpired(nowMs);
		return [...this.order];
	}

	/** Drop lanes whose wait budget is spent. Returns how many were removed. */
	pruneExpired(nowMs: number): number {
		let removed = 0;
		for (let i = this.order.length - 1; i >= 0; i -= 1) {
			const id = this.order[i];
			if (id === undefined) {
				continue;
			}
			const lane = this.lanes.get(id);
			if (lane === undefined || nowMs > lane.deadlineMs) {
				this.order.splice(i, 1);
				this.lanes.delete(id);
				removed += 1;
			}
		}
		return removed;
	}
}

/* ------------------------------------------------------------------------- *
 * Rate limiter
 * ------------------------------------------------------------------------- */

/**
 * `perCredential` is one bucket per credential id, LRU-evicted so state cannot grow unbounded. `global` is the swarm-wide circuit
 * breaker, and every credential draws on it. The review of the Obsidian directory takes a member declared as `global` for the object.
 */
export interface RateLimiterConfig extends Readonly<Record<'perCredential' | 'global', TokenBucketConfig>> {
	/** Hard bound on tracked credential buckets. */
	readonly maxTrackedCredentials?: number;
}

/** Everything a caller needs to pace itself, from one non-mutating read. */
export interface BudgetStatus {
	readonly credentialId: string;
	readonly credentialRemaining: number;
	readonly globalRemaining: number;
	readonly canContinue: boolean;
	readonly retryAfterMs: number;
	readonly trackedCredentials: number;
}

const DEFAULT_MAX_TRACKED_CREDENTIALS = 1024;

/**
 * Per-credential file-read budgets sharing one global bucket.
 *
 * State is in memory only and LRU-bounded; nothing here is persisted, because
 * a rate limit surviving a restart would block the user for no reason.
 */
export class RateLimiter {
	private readonly perCredential: TokenBucketConfig;
	private readonly globalBucket: TokenBucket;
	private readonly maxTrackedCredentials: number;
	/** Insertion order is recency order: re-inserting a key moves it to the back. */
	private readonly buckets = new Map<string, TokenBucket>();
	private evicted = 0;

	constructor(config: RateLimiterConfig) {
		this.perCredential = config.perCredential;
		this.globalBucket = new TokenBucket(config.global);
		const max = config.maxTrackedCredentials ?? DEFAULT_MAX_TRACKED_CREDENTIALS;
		assertFinite('maxTrackedCredentials', max);
		if (max < 1) {
			throw new RangeError(`maxTrackedCredentials must be at least 1, received ${String(max)}.`);
		}
		this.maxTrackedCredentials = max;
	}

	/**
	 * Charge `cost` reads, or refuse the whole request.
	 *
	 * Order and effect are load-bearing:
	 *
	 * 1. Both buckets are checked *without* being charged. Checking the global
	 *    bucket first and charging it would let a caller that cannot pay drain
	 *    the shared budget on its way to being rejected.
	 * 2. Only once both can pay is anything deducted, so a refused admission
	 *    costs nobody — including the nine peers sharing the global bucket.
	 *
	 * Throws `ApiError('RATE_LIMITED')` with `retryable: true` and a positive
	 * `retry_after_ms`. No work has been started at this point, which is what
	 * makes rejection the honest response.
	 */
	admit(credentialId: string, cost: number, nowMs: number): void {
		const bucket = this.bucketFor(credentialId, nowMs);
		if (!bucket.has(cost, nowMs)) {
			throw rateLimited(
				'File-read budget exhausted for this credential.',
				'credential_budget',
				'file_reads',
				bucket.retryAfterMs(cost, nowMs),
			);
		}
		if (!this.globalBucket.has(cost, nowMs)) {
			throw rateLimited(
				'The server-wide file-read budget is exhausted. Reduce concurrent demand or retry later.',
				'global_budget',
				'file_reads',
				this.globalBucket.retryAfterMs(cost, nowMs),
			);
		}
		// Both were proven affordable at this instant with no observable
		// interleaving in between, so these two deductions cannot fail.
		bucket.tryRemove(cost, nowMs);
		this.globalBucket.tryRemove(cost, nowMs);
	}

	/**
	 * The mid-scan gate: can this credential afford one more read right now?
	 *
	 * Never throws, and never deducts. A budget that empties part-way through a
	 * scan is a truncated *result*, not an error — the caller already has useful
	 * work, and throwing would throw it away. That distinction is the whole
	 * reason this method exists separately from `admit`.
	 */
	canContinue(credentialId: string, nowMs: number): boolean {
		const bucket = this.bucketFor(credentialId, nowMs);
		return bucket.has(1, nowMs) && this.globalBucket.has(1, nowMs);
	}

	/**
	 * Deduct one more read (or `cost`) if both buckets can pay. Returns false
	 * without deducting anything when they cannot, so the caller's only decision
	 * is whether to record a `rate_limit` omission.
	 */
	charge(credentialId: string, nowMs: number, cost = 1): boolean {
		const bucket = this.bucketFor(credentialId, nowMs);
		if (!bucket.has(cost, nowMs) || !this.globalBucket.has(cost, nowMs)) {
			return false;
		}
		bucket.tryRemove(cost, nowMs);
		this.globalBucket.tryRemove(cost, nowMs);
		return true;
	}

	status(credentialId: string, nowMs: number): BudgetStatus {
		const bucket = this.bucketFor(credentialId, nowMs);
		const credentialRemaining = bucket.available(nowMs);
		const globalRemaining = this.globalBucket.available(nowMs);
		const canContinue = credentialRemaining >= 1 && globalRemaining >= 1;
		return {
			credentialId,
			credentialRemaining,
			globalRemaining,
			canContinue,
			retryAfterMs: canContinue ? 0 : this.retryAfterMs(credentialId, 1, nowMs),
			trackedCredentials: this.buckets.size,
		};
	}

	/** Milliseconds until one more read is affordable by this credential. */
	retryAfterMs(credentialId: string, cost: number, nowMs: number): number {
		const bucket = this.bucketFor(credentialId, nowMs);
		// A bucket never holds more than its burst, so a longer wait buys nothing.
		const credentialWait = bucket.retryAfterMs(Math.min(cost, bucket.burst), nowMs);
		if (credentialWait > 0) {
			return credentialWait;
		}
		return this.globalBucket.retryAfterMs(Math.min(cost, this.globalBucket.burst), nowMs);
	}

	/** Bound on per-credential state, observable so the bound can be tested. */
	trackedCredentials(): number {
		return this.buckets.size;
	}

	/** How many buckets LRU eviction has dropped. Observability, not control. */
	evictionCount(): number {
		return this.evicted;
	}

	/**
	 * Fetch, or create, the bucket for a credential.
	 *
	 * Every path touches recency, including the per-file mid-scan queries.
	 * Skipping the touch on those would let a long-running scan have its bucket
	 * evicted and silently re-created at full, which is a mid-scan budget reset
	 * and a read-your-budget violation of exactly the kind this module exists to
	 * prevent.
	 */
	private bucketFor(credentialId: string, nowMs: number): TokenBucket {
		const existing = this.buckets.get(credentialId);
		if (existing !== undefined) {
			// Delete-then-set is the recency bump: Map iteration order is insertion order.
			this.buckets.delete(credentialId);
			this.buckets.set(credentialId, existing);
			return existing;
		}
		const created = new TokenBucket(this.perCredential);
		this.buckets.set(credentialId, created);
		this.evictIfNeeded(nowMs);
		return created;
	}

	private evictIfNeeded(nowMs: number): void {
		while (this.buckets.size > this.maxTrackedCredentials) {
			// Prefer a bucket that has refilled completely: dropping it grants no
			// credit it was not already owed, so eviction is provably a no-op on
			// that credential's budget. A credential that still owes reads is
			// therefore never the victim while an idle one exists, and stays
			// throttled across its neighbours' churn.
			const victim = this.leastRecentlyUsedIdle(nowMs) ?? this.leastRecentlyUsed();
			if (victim === undefined) {
				return;
			}
			this.buckets.delete(victim);
			this.evicted += 1;
		}
	}

	private leastRecentlyUsedIdle(nowMs: number): string | undefined {
		for (const [credentialId, bucket] of this.buckets) {
			if (bucket.has(bucket.burst, nowMs)) {
				return credentialId;
			}
		}
		return undefined;
	}

	private leastRecentlyUsed(): string | undefined {
		const oldest = this.buckets.keys().next();
		return oldest.done ? undefined : oldest.value;
	}
}

/* ------------------------------------------------------------------------- *
 * In-flight limiter
 * ------------------------------------------------------------------------- */

export interface InFlightConfig {
	/** Concurrent scans permitted across every credential. */
	readonly globalCap: number;
	/** Concurrent scans one credential may hold. */
	readonly perCredentialCap: number;
	/**
	 * How long a refused caller may wait before it is failed. Bounded on
	 * purpose: docs/internal/concurrency.md is explicit that an unbounded queue is
	 * indistinguishable from a hang, and that a long invisible queue takes the
	 * decision away from an agent that could usefully do something else.
	 */
	readonly maxWaitMs: number;
}

export interface InFlightStatus {
	readonly globalInFlight: number;
	readonly credentialInFlight: number;
	readonly waitingCredentials: number;
	readonly pendingWaiters: number;
}

/** A held slot. Releasing is idempotent, so a double release frees exactly one slot. */
export class InFlightSlot {
	readonly credentialId: string;
	private readonly limiter: InFlightLimiter;
	private released = false;

	constructor(limiter: InFlightLimiter, credentialId: string) {
		this.limiter = limiter;
		this.credentialId = credentialId;
	}

	get isReleased(): boolean {
		return this.released;
	}

	release(): void {
		if (this.released) {
			return;
		}
		this.released = true;
		this.limiter.release(this.credentialId);
	}
}

interface Waiter {
	deadlineMs: number;
}

/**
 * The in-flight cap: a global ceiling and a per-credential ceiling.
 *
 * No timers live here. A wait is expressed as a deadline checked against the
 * injected clock by whoever is waiting, so this class owns the accounting and
 * the caller owns the yielding. Two consequences that are deliberate: a
 * caller cannot extend its own wait by polling again (the deadline is fixed at
 * first refusal), and the rotation makes the *next* waiter eligible on the
 * next attempt rather than handing the slot out at release time, because
 * release has no reference to any waiter.
 */
export class InFlightLimiter {
	private readonly globalCap: number;
	private readonly perCredentialCap: number;
	private readonly maxWaitMs: number;
	private readonly queue = new FairQueue();
	private readonly waiters = new Map<string, Waiter>();
	private readonly held = new Map<string, number>();
	private globalHeld = 0;

	constructor(config: InFlightConfig) {
		for (const [name, value] of [
			['globalCap', config.globalCap],
			['perCredentialCap', config.perCredentialCap],
			['maxWaitMs', config.maxWaitMs],
		] as const) {
			assertFinite(name, value);
			if (value < 0) {
				throw new RangeError(`${name} must not be negative, received ${String(value)}.`);
			}
		}
		this.globalCap = config.globalCap;
		this.perCredentialCap = config.perCredentialCap;
		this.maxWaitMs = config.maxWaitMs;
	}

	/**
	 * Take a slot if one is available to this caller right now, otherwise
	 * `null`. Registers the caller's wait on first refusal so `waitDeadline`
	 * reports it.
	 *
	 * Refusal for any reason — its own cap, the global cap, or simply not its
	 * turn in the rotation — returns `null`, never throws, because the correct
	 * next move is to try again.
	 */
	tryAcquire(credentialId: string, nowMs: number): InFlightSlot | null {
		assertCredentialId(credentialId);
		this.pruneWaiters(nowMs);
		const heldForCredential = this.held.get(credentialId) ?? 0;
		const ownCapReached = heldForCredential >= this.perCredentialCap;
		const globalCapReached = this.globalHeld >= this.globalCap;
		const head = this.queue.peek(nowMs);
		// A head that is itself out of slots cannot use a free one, so it must not
		// hold the rotation against a credential that can.
		const headBlockedByOwnCap =
			head !== undefined && (this.held.get(head) ?? 0) >= this.perCredentialCap;
		const rotationAllows = head === undefined || head === credentialId || headBlockedByOwnCap;

		if (ownCapReached || globalCapReached || !rotationAllows) {
			this.registerWait(credentialId, nowMs);
			return null;
		}

		this.queue.take(nowMs);
		this.waiters.delete(credentialId);
		this.globalHeld += 1;
		this.held.set(credentialId, heldForCredential + 1);
		return new InFlightSlot(this, credentialId);
	}

	/**
	 * Take a slot or fail. Throws `RATE_LIMITED` naming the in-flight cap, with
	 * a positive `retry_after_ms`: the caller's remaining wait budget if it has
	 * one, otherwise the configured maximum it could have waited.
	 *
	 * The wait is cancelled on failure, because a caller that has given up must
	 * not leave a turn in the rotation that delays its peers.
	 */
	acquire(credentialId: string, nowMs: number): InFlightSlot {
		const slot = this.tryAcquire(credentialId, nowMs);
		if (slot !== null) {
			return slot;
		}
		const deadlineMs = this.waitDeadline(credentialId, nowMs) ?? nowMs + this.maxWaitMs;
		this.cancelWait(credentialId);
		throw rateLimited(
			'Too many concurrent scans are already running. Retry after a short delay.',
			'in_flight_cap',
			'concurrent_scans',
			deadlineMs - nowMs,
		);
	}

	/**
	 * Absolute deadline of this credential's wait, or `null` when it is not
	 * waiting. The deadline is observed, not enforced here: the caller decides
	 * whether to keep waiting or fail, which is the whole point of not putting
	 * an invisible queue between the agent and the decision.
	 */
	waitDeadline(credentialId: string, nowMs: number): number | null {
		this.pruneWaiters(nowMs);
		return this.waiters.get(credentialId)?.deadlineMs ?? null;
	}

	/** Abandon a wait, freeing the turn so peers are not blocked behind it. */
	cancelWait(credentialId: string): void {
		this.waiters.delete(credentialId);
		this.queue.remove(credentialId);
	}

	status(credentialId: string, nowMs: number): InFlightStatus {
		this.pruneWaiters(nowMs);
		return {
			globalInFlight: this.globalHeld,
			credentialInFlight: this.held.get(credentialId) ?? 0,
			waitingCredentials: this.queue.laneCount(nowMs),
			pendingWaiters: this.queue.pendingCount(nowMs),
		};
	}

	/**
	 * Scans holding a slot right now, across every credential.
	 *
	 * **Takes no clock, and does not prune.** `globalHeld` is exact as it stands — it is
	 * incremented on acquire and decremented on release, so it cannot drift. Pruning only
	 * affects the *queue*, never this number, so skipping it here changes nothing observable
	 * and avoids having to hand this class a time it does not need.
	 *
	 * That is what lets it be the read behind `GET /v1/health`'s `in_flight_scans`, which is
	 * specified as trivial and synchronous: a health check that needed a clock argument would
	 * be a health check that could fail for the wrong reason.
	 */
	globalInFlight(): number {
		return this.globalHeld;
	}

	/** The rotation itself, for diagnostics and for asserting fairness. */
	rotation(nowMs: number): readonly string[] {
		this.pruneWaiters(nowMs);
		return this.queue.rotation(nowMs);
	}

	/** Called by `InFlightSlot.release()`. Idempotent per held slot. */
	release(credentialId: string): void {
		const heldForCredential = this.held.get(credentialId) ?? 0;
		if (heldForCredential <= 0) {
			return;
		}
		if (heldForCredential === 1) {
			this.held.delete(credentialId);
		} else {
			this.held.set(credentialId, heldForCredential - 1);
		}
		if (this.globalHeld > 0) {
			this.globalHeld -= 1;
		}
	}

	/**
	 * Record the wait once. A repeated refusal must not extend the deadline,
	 * otherwise a caller that polls in a tight loop could wait forever and the
	 * "bounded wait" would be fiction.
	 *
	 * Once the deadline has passed the record is pruned, and a later refusal is
	 * a later request arriving rather than a continuation of an abandoned wait.
	 * Within one wait the budget is fixed, which is the property that matters.
	 */
	private registerWait(credentialId: string, nowMs: number): void {
		if (this.waiters.has(credentialId)) {
			return;
		}
		const deadlineMs = nowMs + this.maxWaitMs;
		this.waiters.set(credentialId, { deadlineMs });
		this.queue.enqueue(credentialId, deadlineMs);
	}

	/**
	 * Forget spent waits lazily, on read, so an abandoned waiter neither blocks
	 * its peers nor grows state without bound. Nothing here depends on a
	 * sweeper running: a request that never calls in again is simply not counted.
	 *
	 * Only strictly-expired records go, which is what keeps a live waiter inside
	 * its own budget while it polls.
	 */
	private pruneWaiters(nowMs: number): void {
		for (const [credentialId, waiter] of this.waiters) {
			if (nowMs > waiter.deadlineMs) {
				this.waiters.delete(credentialId);
			}
		}
		this.queue.pruneExpired(nowMs);
	}
}

/* ------------------------------------------------------------------------- *
 * Request guard
 * ------------------------------------------------------------------------- */

export interface AdmissionOptions {
	readonly credentialId: string;
	/** File reads the caller expects to spend, charged at admission. */
	readonly expectedCost: number;
	/** Absolute request deadline; the deadline trigger of the abort mechanism. */
	readonly deadlineAtMs?: number;
	/** Injected clock. This module never reads a clock of its own. */
	readonly now: () => number;
	/** Injected event-loop yield. The caller owns its timers; this owns none. */
	readonly yieldToEventLoop: () => Promise<void>;
}

export interface AdmissionHandle {
	readonly credentialId: string;
	readonly admittedAtMs: number;
	readonly deadlineAtMs: number | null;
	readonly expectedCost: number;
	readonly isReleased: boolean;
	/**
	 * The single cooperative-abort check: the deadline and the bucket, one
	 * predicate. Check it per batch in the scan loop and charge only when it
	 * holds, exactly as docs/internal/concurrency.md describes.
	 */
	shouldContinue(): boolean;
	/** Which trigger stopped the work, so the omission can be named correctly. */
	stopReason(): AbortReason | null;
	/** Deduct one more read. False when the budget or the deadline forbids it. */
	charge(cost?: number): boolean;
	/** Truncation metadata for a `rate_limit` stop, with the wait until `reads` more are affordable. */
	rateLimitOmission(reads?: number): RateLimitOmission;
	retryAfterMs(reads?: number): number;
	release(): void;
}

class GuardedAdmission implements AdmissionHandle {
	readonly credentialId: string;
	readonly admittedAtMs: number;
	readonly deadlineAtMs: number | null;
	readonly expectedCost: number;

	private readonly slot: InFlightSlot;
	private readonly limiter: RateLimiter;
	private readonly clock: () => number;
	private released = false;

	constructor(
		slot: InFlightSlot,
		limiter: RateLimiter,
		options: AdmissionOptions,
		admittedAtMs: number,
	) {
		this.slot = slot;
		this.limiter = limiter;
		this.credentialId = options.credentialId;
		this.expectedCost = options.expectedCost;
		this.admittedAtMs = admittedAtMs;
		this.deadlineAtMs = options.deadlineAtMs ?? null;
		this.clock = options.now;
	}

	get isReleased(): boolean {
		return this.released;
	}

	shouldContinue(): boolean {
		return this.stopReason() === null;
	}

	stopReason(): AbortReason | null {
		const nowMs = this.clock();
		if (this.deadlineAtMs !== null && nowMs >= this.deadlineAtMs) {
			return 'deadline';
		}
		return this.limiter.canContinue(this.credentialId, nowMs) ? null : 'rate_limit';
	}

	charge(cost = 1): boolean {
		if (!this.shouldContinue()) {
			// A stop is final. Charging past it would spend budget on work that
			// will not be returned.
			return false;
		}
		return this.limiter.charge(this.credentialId, this.clock(), cost);
	}

	rateLimitOmission(reads = 1): RateLimitOmission {
		return {
			reason: RATE_LIMIT_OMISSION_REASON,
			retry_after_ms: this.retryAfterMs(reads),
		};
	}

	retryAfterMs(reads = 1): number {
		return this.limiter.retryAfterMs(this.credentialId, reads, this.clock());
	}

	release(): void {
		if (this.released) {
			return;
		}
		this.released = true;
		this.slot.release();
	}
}

export interface RequestGuardComponents {
	readonly limiter: RateLimiter;
	readonly inFlight: InFlightLimiter;
}

/**
 * One call per request: the whole per-request read discipline, in order.
 *
 * Deliberately thin. Its job is to order the two gates, not to reimplement
 * them, and it holds no logic that a test of the limiter or the queue would not
 * cover. The order is the only thing it owns:
 *
 * 1. Take a concurrency slot, waiting at most the configured budget.
 * 2. Charge the read budget. If the budget refuses, the slot is released
 *    first — a refused request must not occupy global concurrency, and must
 *    certainly not be charged for work it never performed.
 * 3. Hand back a handle exposing the one cooperative-abort predicate, with the
 *    deadline and the bucket as its two triggers.
 *
 * The clock and the yield are injected. This is what keeps the wait loop
 * bounded and deterministic without a single timer in this module: the loop
 * terminates when the waiter's own deadline passes, which it can only observe
 * because the caller supplies the time.
 */
export class RequestGuard {
	private readonly limiter: RateLimiter;
	private readonly inFlight: InFlightLimiter;

	constructor(components: RequestGuardComponents) {
		this.limiter = components.limiter;
		this.inFlight = components.inFlight;
	}

	async admit(options: AdmissionOptions): Promise<AdmissionHandle> {
		const slot = await this.waitForSlot(options);
		const admittedAtMs = options.now();
		try {
			this.limiter.admit(options.credentialId, options.expectedCost, admittedAtMs);
		} catch (error) {
			// The budget refused, so this request will do no work. Freeing the slot
			// first matters: a request that is about to fail must not hold global
			// concurrency while it fails.
			slot.release();
			throw error;
		}
		return new GuardedAdmission(slot, this.limiter, options, admittedAtMs);
	}

	/**
	 * The in-flight wait, bounded by a deadline fixed at the first refusal.
	 *
	 * ## Why the deadline is held here rather than read fresh each pass
	 *
	 * `registerWait` documents the invariant it cannot enforce on its own: "a repeated refusal
	 * must not extend the deadline, otherwise a caller that polls in a tight loop could wait
	 * forever". It cannot enforce it, because `tryAcquire` prunes strictly-expired waiter
	 * records *before* `registerWait` runs — so by the time `registerWait` looks, the waiter it
	 * is refusing is gone, and it faithfully records a brand new one with a deadline a full
	 * `maxWaitMs` in the future. Every poll after expiry therefore slid the deadline forward by
	 * another `maxWaitMs`, and this loop never terminated: an agent that could not get a slot
	 * waited forever instead of being told `RATE_LIMITED`.
	 *
	 * That is not a subtle liveness bug, it is the failure `docs/internal/concurrency.md` names
	 * explicitly — "a long invisible queue is indistinguishable from a hang" — arriving through
	 * the one path that was supposed to bound it.
	 *
	 * The fix is to hold the first deadline this *call* observed and compare against that. The
	 * wait is one attempt, so its budget is one number, fixed when the wait began. It is not a
	 * workaround for the pruning: pruning is correct and necessary (it is what stops an abandoned
	 * waiter from blocking peers or growing state), and a later independent wait legitimately
	 * gets a fresh budget. What must not happen is one wait collecting a fresh budget per poll.
	 */
	private async waitForSlot(options: AdmissionOptions): Promise<InFlightSlot> {
		let budgetMs: number | null = null;

		for (;;) {
			const nowMs = options.now();
			const slot = this.inFlight.tryAcquire(options.credentialId, nowMs);
			if (slot !== null) {
				return slot;
			}

			// Read the registered deadline only to capture it the first time. Later passes keep
			// the captured value even when the record has been pruned and re-registered.
			if (budgetMs === null) {
				budgetMs = this.inFlight.waitDeadline(options.credentialId, nowMs);
			}

			if (budgetMs !== null && nowMs >= budgetMs) {
				this.inFlight.cancelWait(options.credentialId);
				throw rateLimited(
					'Too many concurrent scans are already running. Retry after a short delay.',
					'in_flight_cap',
					'concurrent_scans',
					SPENT_WAIT_RETRY_MS,
				);
			}
			await options.yieldToEventLoop();
		}
	}
}