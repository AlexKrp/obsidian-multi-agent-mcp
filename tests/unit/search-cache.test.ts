/**
 * The shared result cache: LRU discipline, revision invalidation, and canonical keys.
 *
 * docs/internal/concurrency.md states the design in four sentences and this file makes each of them
 * executable, because a cache whose failure mode is a stale answer is the one defect this
 * repository cannot detect on its own:
 *
 * - "keyed on `(query, filters, budget, vault_revision)`" — two spellings of one question must
 *   produce one key, and two different questions must not.
 * - "Cache hits skip the scan entirely" — the LRU's whole value, and the search services'
 *   tests measure it against a read ledger.
 * - "Invalidation is wholesale on any revision change" — asserted through the invalidation
 *   counter, because lazy invalidation with no sweeper is easy to get wrong in the direction
 *   that serves stale results.
 * - "only a complete scan is cached" — the property that keeps a transient failure from
 *   becoming a permanently wrong answer.
 */

import { describe, expect, it } from 'vitest';

import {
	DEFAULT_RESULT_CACHE_CAPACITY,
	DEFAULT_RESULT_CACHE_MAX_BYTES,
	LruResultCache,
	canonicalKey,
	noResultCache,
	type CacheableValue,
} from '../../src/core/search/cache.js';

/**
 * A cacheable stand-in for a `ScannedResult`.
 *
 * `filler` is the size knob the byte bound needs: a `ScannedResult` has no field a test may
 * arbitrarily grow, so the cache is exercised with the constraint it carries
 * (`CacheableValue`) plus one string.
 */
interface TestScan extends CacheableValue {
	readonly filler: string;
}

function scanOf(complete = true, filler = ''): TestScan {
	return { complete, filler };
}

describe('canonical keys', () => {
	it('sorts object keys, so the order a caller wrote them in cannot fork the key', () => {
		expect(canonicalKey({ b: 1, a: 2 })).toBe(canonicalKey({ a: 2, b: 1 }));
		expect(canonicalKey({ a: { d: 1, c: 2 } })).toBe(canonicalKey({ a: { c: 2, d: 1 } }));
	});

	it('keeps array order, because two orders are different questions', () => {
		expect(canonicalKey({ tags: ['a', 'b'] })).not.toBe(canonicalKey({ tags: ['b', 'a'] }));
	});

	it('distinguishes absent from null', () => {
		expect(canonicalKey({ a: null })).not.toBe(canonicalKey({}));
		expect(canonicalKey({ a: 1 })).not.toBe(canonicalKey({ a: '1' }));
	});
});

describe('lookups', () => {
	it('reports a miss, then a hit, and counts both', () => {
		const cache = new LruResultCache<TestScan>();

		expect(cache.get('k', 1)).toBeUndefined();
		expect(cache.store('k', 1, scanOf())).toBe(true);
		expect(cache.get('k', 1)).toEqual({ complete: true, filler: '' });

		const stats = cache.stats;
		expect(stats.hits).toBe(1);
		expect(stats.misses).toBe(1);
		expect(stats.entries).toBe(1);
	});

	it('never overwrites an existing entry', () => {
		const cache = new LruResultCache<TestScan>();
		cache.store('k', 1, { complete: true, filler: 'first' });

		// A scan is deterministic for one revision, so a second answer means one of them is
		// wrong — and the cache is not allowed to choose which.
		expect(cache.store('k', 1, { complete: true, filler: 'second' })).toBe(false);
		expect(cache.get('k', 1)).toEqual({ complete: true, filler: 'first' });
	});
});

describe('revision invalidation', () => {
	it('drops every entry from another revision, on the very next operation', () => {
		const cache = new LruResultCache<TestScan>();
		cache.store('a', 1, scanOf());
		cache.store('b', 1, scanOf());

		expect(cache.get('a', 2)).toBeUndefined();
		const stats = cache.stats;
		// Wholesale, not per path: per-path tracking would only make a stale hit harder to find.
		expect(stats.invalidations).toBe(2);
		expect(stats.entries).toBe(0);
	});

	it('does not resurrect an entry once the revision moves on', () => {
		const cache = new LruResultCache<TestScan>();
		cache.store('k', 1, scanOf());

		cache.get('other', 2);

		expect(cache.get('k', 1)).toBeUndefined();
	});

	it('holds nothing from a revision nobody queries again, because the read is the sweep', () => {
		const cache = new LruResultCache<TestScan>();
		cache.store('k', 1, scanOf());
		// A store for the new revision also prunes: no sweeper, so a stalled timer cannot be
		// what makes this correct.
		cache.store('k2', 2, scanOf());

		expect(cache.stats.entries).toBe(1);
		expect(cache.stats.invalidations).toBe(1);
	});
});

describe('only a complete scan is cached', () => {
	it('refuses an incomplete value', () => {
		const cache = new LruResultCache<TestScan>();

		expect(cache.store('k', 1, scanOf(false))).toBe(false);
		expect(cache.get('k', 1)).toBeUndefined();
		expect(cache.stats.entries).toBe(0);
	});
});

describe('the LRU discipline', () => {
	it('evicts the least recently used entry at capacity', () => {
		const cache = new LruResultCache<TestScan>({ capacity: 2 });
		cache.store('a', 1, scanOf());
		cache.store('b', 1, scanOf());

		// A hit re-inserts, so `a` is now the most recent and `b` the least.
		expect(cache.get('a', 1)).toBeDefined();
		cache.store('c', 1, scanOf());

		expect(cache.get('b', 1)).toBeUndefined();
		expect(cache.get('a', 1)).toBeDefined();
		expect(cache.get('c', 1)).toBeDefined();
		expect(cache.stats.evictions).toBe(1);
	});

	it('bounds the bytes held as well as the count', () => {
		const cache = new LruResultCache<TestScan>({ capacity: 100, maxBytes: 400 });

		for (let index = 0; index < 10; index += 1) {
			cache.store(`k${String(index)}`, 1, { complete: true, filler: 'x'.repeat(100) });
		}

		// A count alone would hold all ten; the byte bound is what actually bounds memory, and
		// it is this repository's priority 2 applied to memory the user pays for.
		expect(cache.stats.entries).toBeLessThan(10);
		expect(cache.stats.heldBytes).toBeLessThanOrEqual(400);
		expect(cache.get('k9', 1)).toBeDefined();
	});

	it('refuses an entry larger than the whole bound, rather than holding it alone', () => {
		const cache = new LruResultCache<TestScan>({ capacity: 10, maxBytes: 200 });
		const stored = cache.store('huge', 1, { complete: true, filler: 'x'.repeat(1_000) });

		// An entry that cannot coexist with anything also cannot evict anything useful: the
		// eviction loop is guarded on a non-empty map, so admitting one leaves `heldBytes`
		// reporting whatever the entry cost and the published bound describing nothing. A
		// refused store is a miss, which the caller already handles by scanning again.
		expect(stored).toBe(false);
		expect(cache.get('huge', 1)).toBeUndefined();
		expect(cache.stats.heldBytes).toBe(0);
		expect(cache.stats.entries).toBe(0);

		// And the refusal must not poison the cache: a value that does fit still lands.
		expect(cache.store('small', 1, scanOf())).toBe(true);
		expect(cache.stats.heldBytes).toBeLessThanOrEqual(200);
	});

	it('accounts for evicted bytes, so the total never drifts upwards', () => {
		const cache = new LruResultCache<TestScan>({ capacity: 2, maxBytes: 10_000 });
		cache.store('a', 1, { complete: true, filler: 'x'.repeat(500) });
		cache.store('b', 1, { complete: true, filler: 'x'.repeat(500) });
		const held = cache.stats.heldBytes;

		for (let index = 0; index < 20; index += 1) {
			cache.store(`k${String(index)}`, 1, { complete: true, filler: 'x'.repeat(500) });
		}

		expect(cache.stats.heldBytes).toBeLessThanOrEqual(held);
		expect(cache.stats.heldBytes).toBeLessThanOrEqual(10_000);
	});
});

describe('configuration', () => {
	it('refuses a capacity or byte bound that is not a positive integer', () => {
		expect(() => new LruResultCache<TestScan>({ capacity: 0 })).toThrow(RangeError);
		expect(() => new LruResultCache<TestScan>({ capacity: 1.5 })).toThrow(RangeError);
		expect(() => new LruResultCache<TestScan>({ maxBytes: -1 })).toThrow(RangeError);
		expect(() => new LruResultCache<TestScan>({ maxBytes: Number.NaN })).toThrow(RangeError);
	});

	it('publishes defaults that bound both count and bytes', () => {
		expect(DEFAULT_RESULT_CACHE_CAPACITY).toBe(64);
		expect(DEFAULT_RESULT_CACHE_MAX_BYTES).toBeGreaterThan(50_000);
	});
});

describe('the cache-free composition', () => {
	it('never reports a hit and never stores anything', () => {
		const none = noResultCache<TestScan>();

		expect(none.store('k', 1, scanOf())).toBe(false);
		expect(none.get('k', 1)).toBeUndefined();
		expect(none.stats).toEqual({
			entries: 0,
			heldBytes: 0,
			hits: 0,
			misses: 0,
			evictions: 0,
			invalidations: 0,
		});
	});
});

describe('clearing', () => {
	it('forgets everything, bytes included', () => {
		const cache = new LruResultCache<TestScan>();
		cache.store('a', 1, { complete: true, filler: 'x'.repeat(200) });

		cache.clear();

		expect(cache.stats.entries).toBe(0);
		expect(cache.stats.heldBytes).toBe(0);
	});
});
