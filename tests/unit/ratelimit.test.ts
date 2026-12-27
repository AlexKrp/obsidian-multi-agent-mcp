import { describe, expect, it } from 'vitest';

import {
	ANONYMOUS_CREDENTIAL_ID,
	FairQueue,
	InFlightLimiter,
	RATE_LIMIT_OMISSION_REASON,
	RateLimiter,
	RequestGuard,
	TokenBucket,
	type RateLimiterConfig,
} from '../../src/core/ratelimit.js';
import { ApiError } from '../../src/types.js';

/**
 * A clock advanced by hand. Everything here is driven through it, so no test
 * depends on wall time and the limiter needs no timer of its own.
 */
class FakeClock {
	private currentMs: number;

	constructor(startMs = 0) {
		this.currentMs = startMs;
	}

	readonly now = (): number => this.currentMs;

	advance(ms: number): void {
		this.currentMs += ms;
	}
}

const makeBucket = (burst: number, refillPerSecond: number): TokenBucket =>
	new TokenBucket({ burst, refillPerSecond });

const makeLimiter = (config: RateLimiterConfig): RateLimiter => new RateLimiter(config);

/** Run a body expected to be refused, and hand back the typed refusal. */
function refusal(body: () => void): ApiError {
	try {
		body();
	} catch (error) {
		if (error instanceof ApiError) {
			return error;
		}
		throw error;
	}
	throw new Error('expected an ApiError, but the call was admitted');
}

/** Await a promise expected to reject, and hand back the rejection. */
async function rejected(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => {
			throw new Error('expected the promise to reject, but it resolved');
		},
		(error: unknown) => error,
	);
}

describe('TokenBucket', () => {
	it('admits exactly its burst and refuses the next request', () => {
		const b = makeBucket(3, 0);
		expect(b.tryRemove(1, 0)).toBe(true);
		expect(b.tryRemove(1, 0)).toBe(true);
		expect(b.tryRemove(1, 0)).toBe(true);
		expect(b.tryRemove(1, 0)).toBe(false);
		expect(b.available(0)).toBe(0);
	});

	it('deducts nothing when it cannot pay in full', () => {
		const b = makeBucket(2, 0);
		expect(b.tryRemove(5, 0)).toBe(false);
		expect(b.available(0)).toBe(2);
	});

	it('refills in proportion to elapsed time', () => {
		// 10 tokens per second.
		const b = makeBucket(100, 10);
		expect(b.tryRemove(100, 0)).toBe(true);
		expect(b.available(0)).toBe(0);
		// 250ms of refill is 2.5 tokens, which cannot cover a 5-read request.
		expect(b.has(5, 250)).toBe(false);
		expect(b.available(500)).toBe(5);
		expect(b.tryRemove(5, 500)).toBe(true);
		// Another 500ms buys exactly 5 more.
		expect(b.available(1000)).toBe(5);
		expect(b.tryRemove(5, 1000)).toBe(true);
		expect(b.has(1, 1000)).toBe(false);
	});

	it('does not bank unbounded credit while idle', () => {
		const b = makeBucket(20, 1);
		expect(b.tryRemove(20, 0)).toBe(true);
		// An hour idle is 3,600 tokens of refill; the bucket holds 20.
		expect(b.available(3_600_000)).toBe(20);
		expect(b.tryRemove(20, 3_600_000)).toBe(true);
		expect(b.has(1, 3_600_000)).toBe(false);
	});

	it('grants nothing when the clock steps backwards', () => {
		const b = makeBucket(10, 10);
		expect(b.tryRemove(10, 1000)).toBe(true);
		expect(b.tryRemove(1, 500)).toBe(false);
		expect(b.available(500)).toBe(0);
		// Real elapsed time still counts once the clock moves forward again.
		expect(b.available(1100)).toBe(1);
		expect(b.tryRemove(1, 1100)).toBe(true);
	});

	it('reports zero wait when affordable and a bounded positive wait otherwise', () => {
		const b = makeBucket(100, 100);
		expect(b.retryAfterMs(1, 0)).toBe(0);
		expect(b.tryRemove(100, 0)).toBe(true);
		expect(b.retryAfterMs(1, 0)).toBe(10);
		// A cost nothing can reach in time is clamped, not reported as Infinity.
		expect(b.retryAfterMs(1_000_000, 0)).toBe(30_000);
	});

	it('rejects an impossible cost rather than quietly ignoring it', () => {
		const b = makeBucket(10, 10);
		expect(() => b.tryRemove(-1, 0)).toThrow(RangeError);
		expect(() => b.tryRemove(Number.NaN, 0)).toThrow(RangeError);
		expect(() => new TokenBucket({ burst: -1, refillPerSecond: 1 })).toThrow(RangeError);
	});
});

describe('RateLimiter admission', () => {
	it('refuses at admission with a positive retry_after', () => {
		const limiter = makeLimiter({
			perCredential: { burst: 1, refillPerSecond: 1 },
			global: { burst: 100, refillPerSecond: 1 },
		});
		limiter.admit('cred_a', 1, 0);

		const error = refusal(() => limiter.admit('cred_a', 1, 0));
		expect(error.code).toBe('RATE_LIMITED');
		expect(error.retryable).toBe(true);
		expect(error.details?.['scope']).toBe('credential_budget');
		expect(error.recovery?.action).toBe('retry_after_delay');
		// The bucket is empty and refills at 1/s, so a unit read is due in 1s.
		expect(error.recovery?.parameters?.['retry_after_ms']).toBe(1_000);
	});

	it('isolates one credential from another', () => {
		const limiter = makeLimiter({
			perCredential: { burst: 2, refillPerSecond: 0 },
			global: { burst: 100, refillPerSecond: 0 },
		});
		limiter.admit('cred_a', 2, 0);
		expect(() => limiter.admit('cred_a', 1, 0)).toThrow(ApiError);
		// cred_b has spent nothing, so it is untouched by cred_a's exhaustion.
		expect(() => limiter.admit('cred_b', 2, 0)).not.toThrow();
		expect(limiter.status('cred_a', 0).credentialRemaining).toBe(0);
		expect(limiter.status('cred_b', 0).credentialRemaining).toBe(0);
		expect(limiter.trackedCredentials()).toBe(2);
	});

	it('caps the swarm collectively, not per credential', () => {
		const perCredentialBurst = 1_000;
		const globalBurst = 500;
		const credentials = Array.from({ length: 10 }, (_, i) => `cred_${i}`);
		const limiter = makeLimiter({
			perCredential: { burst: perCredentialBurst, refillPerSecond: 0 },
			global: { burst: globalBurst, refillPerSecond: 0 },
		});

		let admitted = 0;
		let refused = 0;
		// Collected rather than asserted inside the loop. This runs 10,000
		// iterations, and one `expect` per iteration costs more in assertion
		// bookkeeping than the limiter spends in the work being measured — the
		// test timed out at 5s on the overhead alone. Every refusal is still
		// checked: the scope is recorded here and asserted once below, so a
		// single wrong scope still fails the test.
		const refusalScopes = new Set<string>();
		for (const credentialId of credentials) {
			for (let read = 0; read < perCredentialBurst; read += 1) {
				try {
					limiter.admit(credentialId, 1, 0);
					admitted += 1;
				} catch (error) {
					refusalScopes.add(String((error as ApiError).details?.['scope']));
					refused += 1;
				}
			}
		}

		// Every refusal was the *global* budget, not a per-credential one. If a
		// per-credential bucket had been the binding constraint the swarm would
		// have been throttled by the wrong limit, and the collective cap this
		// test exists to prove would be an accident.
		expect([...refusalScopes]).toEqual(['global_budget']);

		// Ten agents burst exactly 500 reads between them. Per-credential limits
		// alone would have permitted 10 x 1,000 = 10,000, which is the freeze this
		// bucket exists to prevent.
		expect(admitted).toBe(globalBurst);
		expect(refused).toBe(perCredentialBurst * credentials.length - globalBurst);
		expect(perCredentialBurst * credentials.length).toBe(10_000);
		expect(admitted).toBeLessThan(perCredentialBurst * credentials.length);
	});

	it('does not let a refused admission drain the shared budget', () => {
		const limiter = makeLimiter({
			perCredential: { burst: 1, refillPerSecond: 0 },
			global: { burst: 3, refillPerSecond: 0 },
		});
		limiter.admit('cred_a', 1, 0);
		const globalAfterFirst = limiter.status('cred_a', 0).globalRemaining;
		expect(globalAfterFirst).toBe(2);

		// Four refusals against an empty credential bucket: the shared budget
		// must be untouched, or an agent turned away would cost the other nine.
		for (let attempt = 0; attempt < 4; attempt += 1) {
			expect(() => limiter.admit('cred_a', 1, 0)).toThrow(ApiError);
		}
		expect(limiter.status('cred_a', 0).globalRemaining).toBe(globalAfterFirst);

		// The peers' shared budget is intact, so another credential still gets in.
		expect(() => limiter.admit('cred_b', 1, 0)).not.toThrow();
		expect(limiter.status('cred_b', 0).globalRemaining).toBe(globalAfterFirst - 1);
	});

	it('refuses on the global budget even when the credential has plenty', () => {
		const limiter = makeLimiter({
			perCredential: { burst: 100, refillPerSecond: 0 },
			global: { burst: 5, refillPerSecond: 0 },
		});
		const error = refusal(() => limiter.admit('cred_a', 10, 0));
		expect(error.details?.['scope']).toBe('global_budget');
		// The credential's own budget is intact: the global check came first and
		// refused without charging either side.
		expect(limiter.status('cred_a', 0).credentialRemaining).toBe(100);
		expect(limiter.status('cred_a', 0).globalRemaining).toBe(5);
	});

	it('shares one bucket across every anonymous caller', () => {
		const limiter = makeLimiter({
			perCredential: { burst: 2, refillPerSecond: 0 },
			global: { burst: 100, refillPerSecond: 0 },
		});
		limiter.admit(ANONYMOUS_CREDENTIAL_ID, 2, 0);
		expect(() => limiter.admit(ANONYMOUS_CREDENTIAL_ID, 1, 0)).toThrow(ApiError);
		// One sentinel, therefore one bucket — not a pristine one per call.
		expect(limiter.trackedCredentials()).toBe(1);
		expect(ANONYMOUS_CREDENTIAL_ID.length).toBeGreaterThan(0);
	});

	it('makes every refusal retryable with a positive retry_after', () => {
		const limiter = makeLimiter({
			perCredential: { burst: 0, refillPerSecond: 0 },
			global: { burst: 0, refillPerSecond: 0 },
		});
		for (const credentialId of ['cred_a', 'cred_b']) {
			const error = refusal(() => limiter.admit(credentialId, 1, 0));
			expect(error.code).toBe('RATE_LIMITED');
			expect(error.retryable).toBe(true);
			const retryAfter = error.recovery?.parameters?.['retry_after_ms'];
			expect(typeof retryAfter).toBe('number');
			expect(retryAfter).toBeGreaterThan(0);
		}
	});
});

describe('RateLimiter mid-scan accounting', () => {
	it('returns false instead of throwing when the budget empties mid-scan', () => {
		const limiter = makeLimiter({
			perCredential: { burst: 3, refillPerSecond: 0 },
			global: { burst: 100, refillPerSecond: 0 },
		});
		limiter.admit('cred_a', 3, 0);

		expect(limiter.canContinue('cred_a', 0)).toBe(false);
		expect(limiter.charge('cred_a', 0)).toBe(false);
		expect(limiter.status('cred_a', 0).canContinue).toBe(false);
	});

	it('distinguishes a mid-scan stop from an admission rejection', () => {
		const limiter = makeLimiter({
			perCredential: { burst: 2, refillPerSecond: 0 },
			global: { burst: 100, refillPerSecond: 0 },
		});
		limiter.admit('cred_a', 2, 0);

		// Mid-scan: a boolean, no exception, and the budget is left intact.
		expect(() => limiter.charge('cred_a', 0)).not.toThrow();
		expect(limiter.charge('cred_a', 0)).toBe(false);
		expect(limiter.status('cred_a', 0).credentialRemaining).toBe(0);

		// Admission: the same condition, but a typed refusal before work starts.
		expect(refusal(() => limiter.admit('cred_a', 1, 0)).code).toBe('RATE_LIMITED');
	});

	it('charges during work and stops once the burst is spent', () => {
		const limiter = makeLimiter({
			perCredential: { burst: 10, refillPerSecond: 0 },
			global: { burst: 100, refillPerSecond: 0 },
		});
		// A reservation of 2 at admission, the rest spent file by file, exactly as
		// docs/internal/concurrency.md describes the scan loop.
		limiter.admit('cred_a', 2, 0);
		let charged = 0;
		for (let file = 0; file < 100; file += 1) {
			if (!limiter.canContinue('cred_a', 0)) {
				break;
			}
			if (limiter.charge('cred_a', 0)) {
				charged += 1;
			}
		}
		// 2 reserved plus 8 charged fills the 10-read burst, and no more.
		expect(charged).toBe(8);
		expect(limiter.status('cred_a', 0).credentialRemaining).toBe(0);
		expect(limiter.status('cred_a', 0).canContinue).toBe(false);
		expect(limiter.status('cred_a', 0).retryAfterMs).toBeGreaterThan(0);
	});

	it('stops a mid-scan on the global budget, not the credential one', () => {
		const limiter = makeLimiter({
			perCredential: { burst: 100, refillPerSecond: 0 },
			global: { burst: 4, refillPerSecond: 0 },
		});
		limiter.admit('cred_a', 4, 0);
		expect(limiter.canContinue('cred_a', 0)).toBe(false);
		expect(limiter.status('cred_a', 0).credentialRemaining).toBe(96);
		expect(limiter.status('cred_a', 0).globalRemaining).toBe(0);
	});
});

describe('RateLimiter LRU eviction', () => {
	const maxTrackedCredentials = 3;

	it('bounds credential state', () => {
		const limiter = makeLimiter({
			perCredential: { burst: 10, refillPerSecond: 0 },
			global: { burst: 1_000_000, refillPerSecond: 0 },
			maxTrackedCredentials,
		});
		for (let i = 0; i < 25; i += 1) {
			limiter.admit(`cred_${i}`, 1, 0);
			expect(limiter.trackedCredentials()).toBeLessThanOrEqual(maxTrackedCredentials);
		}
		expect(limiter.trackedCredentials()).toBe(maxTrackedCredentials);
		expect(limiter.evictionCount()).toBe(22);
	});

	it('never evicts a credential that still owes reads while an idle one exists', () => {
		const limiter = makeLimiter({
			perCredential: { burst: 10, refillPerSecond: 0 },
			global: { burst: 1_000_000, refillPerSecond: 0 },
			maxTrackedCredentials,
		});
		// The oldest bucket, and the only one not at full.
		limiter.admit('cred_debted', 10, 0);
		for (let i = 0; i < 3; i += 1) {
			limiter.admit(`cred_idle_${i}`, 0, 0);
		}
		limiter.admit('cred_newcomer', 0, 0);

		// Survives its neighbours' churn, and is still throttled afterwards.
		expect(limiter.status('cred_debted', 0).credentialRemaining).toBe(0);
		expect(() => limiter.admit('cred_debted', 1, 0)).toThrow(ApiError);
	});

	it('evicts a fully refilled credential without granting credit it was not owed', () => {
		const limiter = makeLimiter({
			perCredential: { burst: 10, refillPerSecond: 0 },
			global: { burst: 1_000_000, refillPerSecond: 0 },
			maxTrackedCredentials,
		});
		limiter.admit('cred_idle', 0, 0);
		const before = limiter.status('cred_idle', 0).credentialRemaining;
		expect(before).toBe(10);

		for (let i = 0; i < 3; i += 1) {
			limiter.admit(`cred_new_${i}`, 0, 0);
		}

		// cred_idle was the least recently used *and* fully refilled, so its bucket
		// held exactly what a re-created one holds: eviction is budget-neutral.
		expect(limiter.evictionCount()).toBe(1);
		expect(limiter.status('cred_idle', 0).credentialRemaining).toBe(before);
		// It is not a free budget either: re-admission still faces the same burst.
		expect(refusal(() => limiter.admit('cred_idle', 11, 0)).details?.['scope']).toBe(
			'credential_budget',
		);
	});

	it('keeps the global circuit breaker authoritative while buckets are evicted', () => {
		const limiter = makeLimiter({
			perCredential: { burst: 100, refillPerSecond: 0 },
			global: { burst: 250, refillPerSecond: 0 },
			maxTrackedCredentials,
		});
		// A caller cycling ids forces eviction repeatedly. Even so the swarm still
		// cannot exceed the global burst: that is what makes a bounded cache safe.
		let admitted = 0;
		for (let i = 0; i < 500; i += 1) {
			try {
				limiter.admit(`cycling_${i % 7}`, 1, 0);
				admitted += 1;
			} catch (error) {
				expect((error as ApiError).details?.['scope']).toBe('global_budget');
			}
		}
		expect(admitted).toBe(250);
		expect(limiter.evictionCount()).toBeGreaterThan(0);
	});
});

describe('FairQueue', () => {
	it('serves in round-robin order, not arrival order', () => {
		const queue = new FairQueue();
		for (const credentialId of ['a', 'b', 'c']) {
			queue.enqueue(credentialId);
		}
		expect(queue.rotation(0)).toEqual(['a', 'b', 'c']);
		expect([queue.take(0), queue.take(0), queue.take(0)]).toEqual(['a', 'b', 'c']);
		// Each had exactly one turn, so the rotation is spent, not merely rewound.
		expect(queue.isEmpty(0)).toBe(true);
		expect(queue.take(0)).toBeUndefined();

		// Refill it and the next cycle starts at the head of the last rotation
		// again, in the same relative order — arrival order does not re-sort.
		for (const credentialId of ['c', 'b', 'a']) {
			queue.enqueue(credentialId);
		}
		expect(queue.rotation(0)).toEqual(['c', 'b', 'a']);
		expect([queue.take(0), queue.take(0), queue.take(0)]).toEqual(['c', 'b', 'a']);
	});

	it('drains one credential extra turns only after every other has had one', () => {
		const queue = new FairQueue();
		queue.enqueue('a');
		queue.enqueue('a');
		queue.enqueue('a');
		queue.enqueue('b');
		queue.enqueue('c');
		const order = [queue.take(0), queue.take(0), queue.take(0), queue.take(0), queue.take(0)];
		expect(order).toEqual(['a', 'b', 'c', 'a', 'a']);
		expect(queue.pendingCount(0)).toBe(0);
	});

	it('keeps a late arrival behind credentials already waiting', () => {
		const queue = new FairQueue();
		queue.enqueue('a');
		queue.enqueue('b');
		expect(queue.take(0)).toBe('a');
		queue.enqueue('c');
		expect(queue.take(0)).toBe('b');
		expect(queue.take(0)).toBe('c');
	});

	it('stars nobody over a long sequence', () => {
		const credentials = Array.from({ length: 10 }, (_, i) => `cred_${i}`);
		const queue = new FairQueue();
		for (let turn = 0; turn < 200; turn += 1) {
			for (const credentialId of credentials) {
				queue.enqueue(credentialId);
			}
		}

		const served = new Map<string, number>();
		let worstGap = 0;
		let lastIndex = -1;
		for (let service = 0; service < 2_000; service += 1) {
			const credentialId = queue.take(0);
			if (credentialId === undefined) {
				throw new Error('the queue drained early');
			}
			served.set(credentialId, (served.get(credentialId) ?? 0) + 1);
			const index = credentials.indexOf(credentialId);
			if (lastIndex >= 0) {
				const gap = (index - lastIndex + credentials.length) % credentials.length;
				worstGap = Math.max(worstGap, gap);
			}
			lastIndex = index;
		}
		for (const credentialId of credentials) {
			expect(served.get(credentialId)).toBe(200);
		}
		// No credential is overtaken by more than one other per round, so the gap
		// between consecutive services is bounded by the number of lanes.
		expect(worstGap).toBe(1);
	});

	it('forgets a spent wait lazily, so a stalled sweeper cannot wedge it', () => {
		const queue = new FairQueue();
		queue.enqueue('a', 1_000);
		queue.enqueue('b', 5_000);
		expect(queue.rotation(999)).toEqual(['a', 'b']);
		expect(queue.rotation(1_001)).toEqual(['b']);
		expect(queue.depth('a', 1_001)).toBe(0);
		expect(queue.laneCount(1_001)).toBe(1);
		expect(queue.pruneExpired(6_000)).toBe(1);
		expect(queue.isEmpty(6_000)).toBe(true);
	});

	it('removes an abandoned turn on request', () => {
		const queue = new FairQueue();
		queue.enqueue('a');
		queue.enqueue('b');
		expect(queue.remove('a')).toBe(true);
		expect(queue.remove('a')).toBe(false);
		expect(queue.rotation(0)).toEqual(['b']);
	});
});

describe('InFlightLimiter', () => {
	const makeInFlight = (
		overrides: Partial<{ globalCap: number; perCredentialCap: number; maxWaitMs: number }> = {},
	): InFlightLimiter =>
		new InFlightLimiter({ globalCap: 2, perCredentialCap: 1, maxWaitMs: 1_000, ...overrides });

	const heldSlot = (limiter: InFlightLimiter, credentialId: string, nowMs: number) => {
		const slot = limiter.tryAcquire(credentialId, nowMs);
		if (slot === null) {
			throw new Error(`expected ${credentialId} to hold a slot`);
		}
		return slot;
	};

	it('admits up to the global cap and refuses beyond it', () => {
		const limiter = makeInFlight({ globalCap: 3, perCredentialCap: 3 });
		expect(limiter.tryAcquire('a', 0)).not.toBeNull();
		expect(limiter.tryAcquire('b', 0)).not.toBeNull();
		expect(limiter.tryAcquire('c', 0)).not.toBeNull();
		expect(limiter.tryAcquire('d', 0)).toBeNull();
		expect(limiter.status('d', 0).globalInFlight).toBe(3);
	});

	it('enforces the per-credential cap separately from the global one', () => {
		const limiter = makeInFlight({ globalCap: 3, perCredentialCap: 1 });
		heldSlot(limiter, 'a', 0);
		// Two global slots are free, but 'a' may not take a second one.
		expect(limiter.tryAcquire('a', 0)).toBeNull();
		expect(limiter.status('a', 0).credentialInFlight).toBe(1);
		expect(limiter.status('b', 0).globalInFlight).toBe(1);
		expect(limiter.tryAcquire('b', 0)).not.toBeNull();
	});

	it('always frees the slot on release, and exactly once', () => {
		const limiter = makeInFlight({ globalCap: 1, perCredentialCap: 1 });
		const slot = heldSlot(limiter, 'a', 0);
		expect(limiter.status('a', 0).globalInFlight).toBe(1);
		slot.release();
		expect(slot.isReleased).toBe(true);
		expect(limiter.status('a', 0).globalInFlight).toBe(0);
		expect(limiter.status('a', 0).credentialInFlight).toBe(0);
		// A double release must not invent capacity.
		slot.release();
		expect(limiter.status('a', 0).globalInFlight).toBe(0);
		expect(limiter.tryAcquire('b', 0)).not.toBeNull();
	});

	it('refuses with a bounded positive retry_after when no slot is free', () => {
		const limiter = makeInFlight({ globalCap: 1, perCredentialCap: 1, maxWaitMs: 500 });
		heldSlot(limiter, 'a', 0);
		const error = refusal(() => limiter.acquire('b', 0));
		expect(error.code).toBe('RATE_LIMITED');
		expect(error.retryable).toBe(true);
		expect(error.details?.['scope']).toBe('in_flight_cap');
		const retryAfter = error.recovery?.parameters?.['retry_after_ms'];
		expect(retryAfter).toBeGreaterThan(0);
		expect(retryAfter).toBeLessThanOrEqual(500);
	});

	it('will not let a caller extend its wait by polling again', () => {
		const limiter = makeInFlight({ globalCap: 1, perCredentialCap: 1, maxWaitMs: 1_000 });
		heldSlot(limiter, 'a', 0);
		expect(limiter.tryAcquire('b', 0)).toBeNull();
		expect(limiter.waitDeadline('b', 0)).toBe(1_000);
		// Polling at t=900 must not move the deadline: a tight loop cannot buy
		// itself an unbounded wait.
		expect(limiter.tryAcquire('b', 900)).toBeNull();
		expect(limiter.waitDeadline('b', 900)).toBe(1_000);
		expect(limiter.waitDeadline('b', 1_000)).toBe(1_000);
		// Once spent, the turn is forgotten rather than blocking peers.
		expect(limiter.waitDeadline('b', 1_001)).toBeNull();
		expect(limiter.status('b', 1_001).waitingCredentials).toBe(0);
	});

	it('serves contending credentials round-robin, never arrival-ordered', () => {
		const limiter = makeInFlight({ globalCap: 1, perCredentialCap: 1 });
		const held = heldSlot(limiter, 'a', 0);
		// 'a' holds the only slot. 'b' arrives first, then 'c', then 'd'.
		expect(limiter.tryAcquire('b', 0)).toBeNull();
		expect(limiter.tryAcquire('c', 0)).toBeNull();
		expect(limiter.tryAcquire('d', 0)).toBeNull();
		expect(limiter.rotation(0)).toEqual(['b', 'c', 'd']);

		held.release();
		const order: string[] = [];
		// 'b' is polled twice in a row. First-come-first-served would serve it
		// twice there; round-robin makes it wait for 'c' and 'd' instead.
		for (const credentialId of ['b', 'b', 'c', 'd', 'b']) {
			const slot = limiter.tryAcquire(credentialId, 0);
			if (slot === null) {
				continue;
			}
			order.push(credentialId);
			slot.release();
		}
		expect(order).toEqual(['b', 'c', 'd', 'b']);
	});

	it('does not let a credential blocked by its own cap hold the rotation', () => {
		const limiter = makeInFlight({ globalCap: 3, perCredentialCap: 1 });
		heldSlot(limiter, 'a', 0);
		// 'a' now waits for a slot it cannot have and sits at the head.
		expect(limiter.tryAcquire('a', 0)).toBeNull();
		expect(limiter.rotation(0)).toEqual(['a']);
		// 'b' can still use a free global slot rather than idling behind 'a'.
		const slot = limiter.tryAcquire('b', 0);
		expect(slot).not.toBeNull();
		slot?.release();
	});

	it('frees a cancelled wait so the next caller is not delayed', () => {
		const limiter = makeInFlight({ globalCap: 1, perCredentialCap: 1 });
		heldSlot(limiter, 'a', 0);
		expect(limiter.tryAcquire('b', 0)).toBeNull();
		limiter.cancelWait('b');
		expect(limiter.status('b', 0).pendingWaiters).toBe(0);
		limiter.release('a');
		expect(limiter.tryAcquire('b', 0)).not.toBeNull();
	});

	it('rejects a nonsensical configuration rather than starting unbounded', () => {
		expect(() => new InFlightLimiter({ globalCap: -1, perCredentialCap: 1, maxWaitMs: 0 })).toThrow(
			RangeError,
		);
		expect(() =>
			makeLimiter({
				perCredential: { burst: 1, refillPerSecond: 1 },
				global: { burst: 1, refillPerSecond: 1 },
				maxTrackedCredentials: 0,
			}),
		).toThrow(RangeError);
	});
});

describe('RequestGuard', () => {
	const guardOver = (
		overrides: { credentialBurst?: number; globalBurst?: number; globalCap?: number; maxWaitMs?: number } = {},
	) => {
		const limiter = makeLimiter({
			perCredential: { burst: overrides.credentialBurst ?? 100, refillPerSecond: 0 },
			global: { burst: overrides.globalBurst ?? 1_000_000, refillPerSecond: 0 },
		});
		const inFlight = new InFlightLimiter({
			globalCap: overrides.globalCap ?? 3,
			perCredentialCap: 1,
			maxWaitMs: overrides.maxWaitMs ?? 1_000,
		});
		return { guard: new RequestGuard({ limiter, inFlight }), limiter, inFlight };
	};

	const yieldClock = (clock: FakeClock, stepMs: number) => async (): Promise<void> => {
		clock.advance(stepMs);
	};

	it('takes a slot, charges the budget, and exposes both abort triggers', async () => {
		const clock = new FakeClock();
		const { guard, inFlight } = guardOver({ credentialBurst: 10 });
		const handle = await guard.admit({
			credentialId: 'cred_a',
			expectedCost: 2,
			deadlineAtMs: 5_000,
			now: clock.now,
			yieldToEventLoop: yieldClock(clock, 10),
		});

		expect(inFlight.status('cred_a', 0).credentialInFlight).toBe(1);
		expect(handle.admittedAtMs).toBe(0);
		expect(handle.stopReason()).toBeNull();
		expect(handle.charge()).toBe(true);

		handle.release();
		expect(handle.isReleased).toBe(true);
		expect(inFlight.status('cred_a', 0).globalInFlight).toBe(0);
		// Release is idempotent, so a second call cannot free another request's slot.
		handle.release();
		expect(inFlight.status('cred_a', 0).globalInFlight).toBe(0);
	});

	it('reports the deadline trigger and refuses to charge past it', async () => {
		const clock = new FakeClock();
		const { guard } = guardOver({ credentialBurst: 10 });
		const handle = await guard.admit({
			credentialId: 'cred_a',
			expectedCost: 1,
			deadlineAtMs: 100,
			now: clock.now,
			yieldToEventLoop: yieldClock(clock, 1),
		});
		expect(handle.shouldContinue()).toBe(true);
		clock.advance(100);
		expect(handle.stopReason()).toBe('deadline');
		expect(handle.shouldContinue()).toBe(false);
		expect(handle.charge()).toBe(false);
	});

	it('reports the bucket trigger and names the omission reason', async () => {
		const clock = new FakeClock();
		const { guard } = guardOver({ credentialBurst: 2 });
		const handle = await guard.admit({
			credentialId: 'cred_a',
			expectedCost: 1,
			now: clock.now,
			yieldToEventLoop: yieldClock(clock, 1),
		});
		expect(handle.charge()).toBe(true);
		expect(handle.stopReason()).toBe('rate_limit');
		expect(handle.shouldContinue()).toBe(false);
		const omission = handle.rateLimitOmission();
		expect(omission.reason).toBe(RATE_LIMIT_OMISSION_REASON);
		expect(omission.retry_after_ms).toBeGreaterThan(0);
	});

	it('releases the slot and charges nothing when the budget refuses', async () => {
		const clock = new FakeClock();
		const { guard, limiter, inFlight } = guardOver({ credentialBurst: 1, globalBurst: 5 });
		const first = await guard.admit({
			credentialId: 'cred_a',
			expectedCost: 1,
			now: clock.now,
			yieldToEventLoop: yieldClock(clock, 1),
		});
		const globalAfterFirst = limiter.status('cred_a', 0).globalRemaining;
		first.release();

		const error = await rejected(
			guard.admit({
				credentialId: 'cred_a',
				expectedCost: 1,
				now: clock.now,
				yieldToEventLoop: yieldClock(clock, 1),
			}),
		);
		expect(error).toBeInstanceOf(ApiError);
		expect((error as ApiError).details?.['scope']).toBe('credential_budget');
		// The slot was taken and given straight back: a request about to fail must
		// not hold global concurrency while it fails.
		expect(inFlight.status('cred_a', 0).globalInFlight).toBe(0);
		expect(limiter.status('cred_a', 0).globalRemaining).toBe(globalAfterFirst);
	});

	it('fails a contended request once its bounded wait is spent', async () => {
		const clock = new FakeClock();
		const { guard } = guardOver({ globalCap: 1, maxWaitMs: 400 });
		const holder = await guard.admit({
			credentialId: 'cred_holder',
			expectedCost: 0,
			now: clock.now,
			yieldToEventLoop: yieldClock(clock, 100),
		});

		const error = await rejected(
			guard.admit({
				credentialId: 'cred_late',
				expectedCost: 0,
				now: clock.now,
				yieldToEventLoop: yieldClock(clock, 100),
			}),
		);
		expect(error).toBeInstanceOf(ApiError);
		const api = error as ApiError;
		expect(api.code).toBe('RATE_LIMITED');
		expect(api.retryable).toBe(true);
		expect(api.details?.['scope']).toBe('in_flight_cap');
		expect(api.recovery?.parameters?.['retry_after_ms']).toBeGreaterThan(0);
		// A bounded wait, not an unbounded queue: the loop gave up at 400ms.
		expect(clock.now()).toBe(400);
		holder.release();
	});

	it('lets a contended caller in as soon as a slot is released', async () => {
		const clock = new FakeClock();
		const { guard } = guardOver({ globalCap: 1 });
		const holder = await guard.admit({
			credentialId: 'cred_holder',
			expectedCost: 0,
			now: clock.now,
			yieldToEventLoop: yieldClock(clock, 50),
		});

		let released = false;
		const handle = await guard.admit({
			credentialId: 'cred_waiter',
			expectedCost: 0,
			now: clock.now,
			yieldToEventLoop: async () => {
				clock.advance(50);
				if (!released) {
					released = true;
					holder.release();
				}
			},
		});
		expect(released).toBe(true);
		expect(handle.credentialId).toBe('cred_waiter');
		handle.release();
	});
});