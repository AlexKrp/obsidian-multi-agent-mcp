import { describe, expect, it } from 'vitest';

import { ApiError } from '../../src/types.js';
import {
	CONCURRENT_SCANS_GLOBAL,
	CONCURRENT_SCANS_PER_CREDENTIAL,
	FILE_READS_PER_CREDENTIAL_BURST,
	IN_FLIGHT_WAIT_MS,
} from '../../src/core/limits.js';
import { createRuntime, createVaultRevision, type Runtime } from '../../src/core/runtime.js';

/**
 * The composed runtime: the vault revision, the in-flight count, and admission ordering.
 *
 * Three things are asserted here that nothing else in the suite covers:
 *
 * - **The revision starts at 1.** `0` is what `NO_RUNTIME` reports, and it is the one value a
 *   cursor cannot be minted under, so a real runtime must never hold it.
 * - **The in-flight count moves.** Before the limiter was composed, `GET /v1/health` reported a
 *   hardcoded `0` forever. A count that cannot change is a count nobody is measuring, so the
 *   assertion is that admission actually moves it rather than merely that it reads zero.
 * - **The budget and the cap are enforced together**, in the order `docs/internal/concurrency.md`
 *   requires. A refused request must not hold global concurrency while it fails.
 */

/** A clock the test moves by hand, so nothing here depends on wall time. */
function manualClock(startMs = 1_000): { now: () => number; advance: (ms: number) => void } {
	let current = startMs;
	return { now: () => current, advance: (ms) => (current += ms) };
}

/**
 * The yield the wait loop uses, which **advances the clock**.
 *
 * Not a no-op, and the reason is structural rather than incidental: `RequestGuard.waitForSlot`
 * terminates only when its own deadline passes, which it can observe only because the caller's
 * clock moves. A yield that returned without advancing time would spin forever — which is
 * exactly the property that makes the bounded wait trustworthy in production, so the harness
 * has to honour it rather than route around it.
 */
function yielding(clock: { advance: (ms: number) => void }, stepMs = IN_FLIGHT_WAIT_MS + 1): () => Promise<void> {
	return async () => {
		clock.advance(stepMs);
	};
}

describe('the vault revision', () => {
	it('starts at 1, because 0 is the value that means "no revision"', () => {
		// `NO_RUNTIME` reports 0 and `decodeCursor` treats a revision of 0 as unusable, so a
		// real vault holding 0 would be indistinguishable from an app with no runtime composed.
		expect(createVaultRevision().current()).toBe(1);
	});

	it('advances by one per bump, and never repeats', () => {
		const revision = createVaultRevision();
		const seen = [revision.current(), revision.bump(), revision.bump(), revision.bump()];

		expect(seen).toEqual([1, 2, 3, 4]);
		expect(revision.current()).toBe(4);
	});

	it('never goes backwards, which is the property a cache key and a cursor depend on', () => {
		const revision = createVaultRevision();
		const reads: number[] = [];

		for (let index = 0; index < 5; index += 1) {
			reads.push(revision.current());
			revision.bump();
			reads.push(revision.current());
		}

		// Non-decreasing, not strictly increasing: reading either side of a bump legitimately
		// observes the same value twice. What must never happen is a *decrease*, because a
		// cursor minted under a later revision would then validate against an earlier one.
		for (let index = 1; index < reads.length; index += 1) {
			expect(reads[index]).toBeGreaterThanOrEqual(reads[index - 1] as number);
		}
		expect(reads[0]).toBe(1);
		expect(reads[reads.length - 1]).toBe(6);
	});

	it('bumps freely rather than coalescing, because a spurious bump is safe and a missed one is not', () => {
		// Obsidian emits several events for one user action. Coalescing them would be a latency
		// optimisation; not coalescing costs a rescan. Only a *missed* bump is a correctness
		// problem, so the counter is deliberately allowed to over-report.
		const revision = createVaultRevision();
		const before = revision.current();
		// Three events for one save, as Obsidian delivers them.
		revision.bump();
		revision.bump();
		revision.bump();

		expect(revision.current()).toBe(before + 3);
	});
});

describe('the composed runtime', () => {
	it('reports a live revision through both spellings', () => {
		const runtime = createRuntime();

		expect(runtime.vaultRevision()).toBe(runtime.revision.current());
		expect(runtime.vaultRevision()).toBe(1);

		runtime.revision.bump();
		expect(runtime.vaultRevision()).toBe(2);
	});

	it('satisfies the two-method seam health reports', () => {
		const runtime: Runtime = createRuntime();

		// The seam is structural, so this assignment is the check that the composition site
		// provides what `GET /v1/health` reads. `RuntimeStatus` is an adapter interface, so the
		// shape is spelled out here rather than imported.
		const seam: { inFlightScans(): number; vaultRevision(): number } = runtime;
		expect(seam.inFlightScans()).toBe(0);
		expect(seam.vaultRevision()).toBe(1);
	});

	it('starts with nothing in flight, and says so', () => {
		expect(createRuntime().inFlightScans()).toBe(0);
	});

	it('counts a scan in flight while it is admitted, and releases it on release', async () => {
		const runtime = createRuntime();
		const clock = manualClock();

		const handle = await runtime.admit({
			credentialId: 'cred_a',
			expectedCost: 1,
			now: clock.now,
			yieldToEventLoop: yielding(clock),
		});

		// The property that was false before the limiter was composed: this number moves.
		expect(runtime.inFlightScans()).toBe(1);

		handle.release();
		expect(runtime.inFlightScans()).toBe(0);
	});

	it('refuses a second concurrent scan for the same credential', async () => {
		const runtime = createRuntime();
		const clock = manualClock();
		const admit = () =>
			runtime.admit({ credentialId: 'cred_a', expectedCost: 1, now: clock.now, yieldToEventLoop: yielding(clock) });

		const first = await admit();
		// Per-credential cap is 1, so a second scan for the same credential has nothing to
		// wait for and is refused rather than queued invisibly.
		expect(CONCURRENT_SCANS_PER_CREDENTIAL).toBe(1);

		await expect(admit()).rejects.toThrow(ApiError);
		first.release();
		expect(runtime.inFlightScans()).toBe(0);
	});

	it('holds a global cap across credentials, and refuses past it', async () => {
		const runtime = createRuntime();
		const clock = manualClock();
		const admit = (credentialId: string) =>
			runtime.admit({ credentialId, expectedCost: 1, now: clock.now, yieldToEventLoop: yielding(clock) });

		const held = [];
		for (let index = 0; index < CONCURRENT_SCANS_GLOBAL; index += 1) {
			held.push(await admit(`cred_${String(index)}`));
		}
		expect(runtime.inFlightScans()).toBe(CONCURRENT_SCANS_GLOBAL);

		// A *different* credential is still refused, because the global cap is the control
		// that keeps the editor responsive. Per-credential limits alone would let ten agents
		// each take their own slot and overwhelm the event loop.
		await expect(admit('cred_overflow')).rejects.toThrow(ApiError);

		for (const handle of held) {
			handle.release();
		}
		expect(runtime.inFlightScans()).toBe(0);
	});

	it('charges the read budget at admission, so a refusal costs no reads', async () => {
		const runtime = createRuntime();
		const clock = manualClock();

		await expect(
			runtime.admit({
				credentialId: 'cred_a',
				// More file reads than the whole per-credential burst.
				expectedCost: FILE_READS_PER_CREDENTIAL_BURST + 1,
				now: clock.now,
				yieldToEventLoop: yielding(clock),
			}),
		).rejects.toThrow(ApiError);

		// The slot is released *before* the budget refusal propagates, so a request that is
		// about to fail does not hold global concurrency while it fails. That ordering is the
		// one thing `RequestGuard` owns, so it is the thing worth asserting here.
		expect(runtime.inFlightScans()).toBe(0);
	});

	it('reports which trigger stopped cooperative work', async () => {
		const runtime = createRuntime();
		const clock = manualClock();

		const handle = await runtime.admit({
			credentialId: 'cred_a',
			expectedCost: 1,
			now: clock.now,
			yieldToEventLoop: yielding(clock),
		});

		expect(handle.shouldContinue()).toBe(true);
		expect(handle.stopReason()).toBeNull();

		handle.release();
	});

	it('names a budget stop as rate_limit, so the omission reason is reportable', async () => {
		const runtime = createRuntime();
		const clock = manualClock();

		// Admitted with room to spare, so the refusal happens *mid-scan* rather than at
		// admission. Those are the two different signals `docs/internal/concurrency.md` separates:
		// `RATE_LIMITED` at the gate versus a truncated result named in `omitted`.
		const handle = await runtime.admit({
			credentialId: 'cred_a',
			expectedCost: 1,
			now: clock.now,
			yieldToEventLoop: yielding(clock),
		});

		// Drained one read at a time, which is the discipline docs/internal/concurrency.md's "Accounting
		// happens during work" specifies and the shape `scan.ts` charges in.
		//
		// **REPORTED: `charge(n)` and `stopReason()` diverge for n > 1.** `stopReason()` asks
		// `canContinue`, which is "is at least one unit left", while `charge(n)` needs the full
		// `n`. So a batch charge can return false while `stopReason()` still reports `null` — the
		// scan stopped and cannot say why. Harmless on the unit-charge path every caller in this
		// repository uses, and changing `canContinue` to mean "can afford an arbitrary batch"
		// would make it useless as a cheap predicate, so this records the shape instead of
		// quietly widening a core contract. An adapter that batches charges would have to carry
		// its own stop reason.
		let charged = 0;
		while (handle.charge(1)) {
			charged += 1;
			if (charged > FILE_READS_PER_CREDENTIAL_BURST + 10) {
				break;
			}
		}

		expect(charged).toBeGreaterThan(0);
		// The stop has to be nameable as `rate_limit` rather than surfacing as a generic
		// truncation — otherwise `meta.omitted` cannot say why the result is partial.
		expect(handle.charge(1)).toBe(false);
		expect(handle.stopReason()).toBe('rate_limit');
		expect(handle.rateLimitOmission().reason).toBe('rate_limit');
		expect(handle.rateLimitOmission().retry_after_ms).toBeGreaterThan(0);

		handle.release();
	});

	it('refuses a deadline that has already passed', async () => {
		const runtime = createRuntime();
		const clock = manualClock();

		const handle = await runtime.admit({
			credentialId: 'cred_a',
			expectedCost: 1,
			deadlineAtMs: clock.now() - 1,
			now: clock.now,
			yieldToEventLoop: yielding(clock),
		});

		// Admitted, because the deadline is observed cooperatively rather than enforced at
		// admission — the two triggers stay distinguishable.
		expect(handle.charge(1)).toBe(false);
		expect(handle.stopReason()).toBe('deadline');

		handle.release();
	});

	it('bounds the in-flight wait instead of waiting forever', async () => {
		// **Regression test.** `RequestGuard.waitForSlot` used to re-read the wait deadline on
		// every pass. `tryAcquire` prunes expired waiter records before `registerWait` runs, so
		// each poll after expiry looked like a first refusal and minted a fresh `maxWaitMs`
		// budget — sliding the deadline forward forever. An agent that could not get a slot hung
		// instead of being told `RATE_LIMITED`, which is the "a long invisible queue is
		// indistinguishable from a hang" failure docs/internal/concurrency.md names.
		//
		// Same credential deliberately: the per-credential cap is 1, so a second scan cannot be
		// admitted at all. The clock jumps *past* the deadline on the first yield, which is what a
		// real event loop does across a long pause and what a slow scan does. That is the case
		// that looped.
		const runtime = createRuntime();
		const clock = manualClock();
		const held = await runtime.admit({
			credentialId: 'cred_a',
			expectedCost: 1,
			now: clock.now,
			yieldToEventLoop: yielding(clock),
		});

		await expect(
			runtime.admit({
				credentialId: 'cred_a',
				expectedCost: 1,
				now: clock.now,
				yieldToEventLoop: yielding(clock),
			}),
		).rejects.toThrow(ApiError);

		held.release();
	});

	it('gives a later, independent wait a fresh budget rather than inheriting a spent one', async () => {
		// The fix holds one budget per `admit` call, not per credential forever. A caller that
		// retries after being refused gets to try again on its own terms — otherwise the fix
		// would trade an unbounded wait for a permanently poisoned credential.
		const runtime = createRuntime();
		const clock = manualClock();
		const held = await runtime.admit({
			credentialId: 'cred_a',
			expectedCost: 1,
			now: clock.now,
			yieldToEventLoop: yielding(clock),
		});

		await expect(
			runtime.admit({
				credentialId: 'cred_a',
				expectedCost: 1,
				now: clock.now,
				yieldToEventLoop: yielding(clock),
			}),
		).rejects.toThrow(ApiError);

		held.release();

		// Released, so the next attempt is admitted rather than refused on a stale deadline.
		const retry = await runtime.admit({
			credentialId: 'cred_a',
			expectedCost: 1,
			now: clock.now,
			yieldToEventLoop: yielding(clock),
		});
		expect(retry.credentialId).toBe('cred_a');
		retry.release();
	});

	it('gives two runtimes independent state, because sharing would halve the truth', () => {
		// Documented as a composition constraint rather than a runtime guarantee: `createRuntime`
		// cannot enforce that `main.ts` calls it once, but a test that pins the *reason* is
		// better than a comment nobody reads.
		const first = createRuntime();
		const second = createRuntime();

		first.revision.bump();

		expect(first.vaultRevision()).toBe(2);
		expect(second.vaultRevision()).toBe(1);
	});
});