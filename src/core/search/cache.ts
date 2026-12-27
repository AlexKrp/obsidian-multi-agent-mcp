/**
 * The shared search result cache.
 *
 * Swarm agents frequently ask **overlapping** questions — that is partly why they are
 * coordinating in the first place — so a cache converts duplicate scans into one. Two
 * agents searching the same phrase against the same revision of the same vault is one
 * scan, not two, and on a 5,000-note vault that is the difference between 5,000 file
 * reads and 10,000 on the event loop the user is typing in
 * (docs/internal/concurrency.md, "Shared result cache").
 *
 * ## Keyed on `(query, filters, budget, vault_revision)`
 *
 * The key is built by the caller and is a canonical JSON string, so two requests that
 * differ only in the **order** of their property names share an entry. Key parts that
 * are already sorted (`createFilters` sorts them) and normalised (`createFilters`
 * normalises the prefix and the tags) therefore do not need normalising here — a
 * difference in the key is a difference in the question.
 *
 * `vault_revision` is part of the key, and it is the *only* invalidation mechanism.
 * Whole-revision invalidation is what docs/internal/search.md specifies ("Invalidation is
 * wholesale on any revision change; per-path invalidation is finer but not worth the
 * complexity yet"), and it is the correct direction to be blunt in: a stale search result
 * served under a new revision is a confidently wrong answer, which is the worst outcome
 * this repository has, and per-path tracking would only make that bug harder to find.
 *
 * ## Invalidation is lazy, and there is no timer
 *
 * Every read drops the entries belonging to other revisions. Nothing sweeps: expiry is
 * evaluated on read, exactly as `FairQueue.pruneExpired` and
 * `InFlightLimiter.pruneWaiters` do it, so a stalled timer cannot wedge the cache and a
 * plugin that runs for months cannot accumulate entries for revisions that happened
 * yesterday. The cost is one iteration of a small map per read, which is free at the
 * published capacity.
 *
 * ## Only a complete scan is cached
 *
 * Enforced by the caller, which sets `complete: false` on a scan that stopped early or
 * lost a candidate, and this module refuses to store such a value. The reason is that
 * incompleteness is a property of a **moment**, not of the vault: a file that was
 * unreadable a moment ago may be readable now, and serving the cached answer would keep
 * hiding it until the next vault change bumped the revision — turning a transient
 * condition into a permanently wrong one.
 *
 * ## What the cache must not be
 *
 * A second source of truth for content. Entries are results, keyed on a revision, and
 * every one of them is discarded wholesale the moment that revision stops being current.
 * Nothing here persists, and nothing here survives a reload.
 *
 * This module imports nothing from `obsidian`, so it is testable without a runtime.
 */

import { byteCostOf } from './scan.js';

/* ------------------------------------------------------------------------- *
 * Configuration
 * ------------------------------------------------------------------------- */

/**
 * Entries retained.
 *
 * Small on purpose. A cache that grows is a memory leak in a plugin that runs for
 * months, and the win is entirely in the *hot* case — the second identical question —
 * which is a handful of entries wide. 64 covers a swarm of agents converging on the same
 * handful of questions without holding a scan's worth of results in memory.
 */
export const DEFAULT_RESULT_CACHE_CAPACITY = 64;

/**
 * Most serialised bytes the cache holds, across every entry.
 *
 * A quarter of a megabyte. A 50,000-byte response is the published byte ceiling, so this holds
 * the five largest answers a caller can ask for, or a hundred small ones — and it is a real
 * bound rather than a hope, because `store` evicts until the total fits.
 */
export const DEFAULT_RESULT_CACHE_MAX_BYTES = 262_144;

/* ------------------------------------------------------------------------- *
 * The cache
 * ------------------------------------------------------------------------- */

/** What one cache lookup and one store report. Observability, not control. */
export interface ResultCacheStats {
	/** Entries currently held, across every revision. */
	readonly entries: number;
	/** Serialised bytes currently held. Never above the configured bound. */
	readonly heldBytes: number;
	/** Lookups that returned a value. */
	readonly hits: number;
	/** Lookups that did not. */
	readonly misses: number;
	/** Stores refused because the cache was at capacity. */
	readonly evictions: number;
	/** Entries dropped for belonging to a superseded revision. */
	readonly invalidations: number;
}

/**
 * What a cache entry must be able to say about itself.
 *
 * The constraint is the mechanism, not a convention: a `ResultCache` cannot store a
 * value that cannot report whether it is complete, so "only a complete scan is cached"
 * cannot be forgotten by a caller that is in a hurry. `ScannedResult` in
 * `src/core/search/scan.ts` is the value both services store, and its `complete` flag
 * is the whole of it.
 */
export interface CacheableValue {
	readonly complete: boolean;
}

/**
 * A bounded LRU keyed on a canonical string.
 *
 * Recency is `Map` insertion order, and a hit re-inserts — the same trick
 * `RateLimiter.bucketFor` uses for the same reason. Eviction drops the least recently
 * used entry.
 */
export interface ResultCache<T extends CacheableValue> {
	/**
	 * The value stored for `key` under `vaultRevision`, or `undefined`.
	 *
	 * Drops every entry from another revision first, so a caller never has to invalidate
	 * anything and a read is also the garbage collection.
	 */
	get(key: string, vaultRevision: number): T | undefined;
	/**
	 * Store a value, or refuse it. `false` means nothing was stored.
	 *
	 * Refused when the value is **incomplete** (see the module header), when an entry
	 * already exists for the key, or when the value is not storable at all. It never
	 * overwrites: a scan is deterministic for a given revision, so two different answers
	 * for one key would mean one of them is wrong, and the cache is not allowed to choose
	 * which.
	 */
	store(key: string, vaultRevision: number, value: T): boolean;
	/** Everything currently held. */
	clear(): void;
	readonly stats: ResultCacheStats;
}

export interface ResultCacheOptions {
	/** Entries retained. Must be at least 1. */
	readonly capacity?: number;
	/**
	 * Most serialised bytes held across every entry.
	 *
	 * A count alone bounds the *number* of entries and not their size, and an entry here is a
	 * whole ranked result set: a query that matches every note in a 2,000-note vault produces
	 * one large value. So the cache is byte-bounded too, which is this repository's priority 2
	 * applied to memory the user pays for.
	 */
	readonly maxBytes?: number;
}

/**
 * Build a result cache.
 *
 * A class rather than a closure over a `Map` so the LRU discipline — re-insert on hit,
 * evict the oldest, prune other revisions on read — lives in one place rather than in
 * each `get` and `set` a caller writes.
 */
export class LruResultCache<T extends CacheableValue> implements ResultCache<T> {
	private readonly capacity: number;
	private readonly maxBytes: number;
	/** Insertion order is recency order; the key includes its revision. */
	private readonly entries = new Map<
		string,
		{ readonly revision: number; readonly bytes: number; readonly value: T }
	>();
	private heldBytes = 0;
	private hits = 0;
	private misses = 0;
	private evictions = 0;
	private invalidations = 0;

	constructor(options: ResultCacheOptions = {}) {
		const capacity = options.capacity ?? DEFAULT_RESULT_CACHE_CAPACITY;
		const maxBytes = options.maxBytes ?? DEFAULT_RESULT_CACHE_MAX_BYTES;
		for (const [name, value] of [
			['capacity', capacity],
			['maxBytes', maxBytes],
		] as const) {
			if (!Number.isSafeInteger(value) || value < 1) {
				throw new RangeError(
					`result cache ${name} must be a positive integer, received ${String(value)}.`,
				);
			}
		}
		this.capacity = capacity;
		this.maxBytes = maxBytes;
	}

	get stats(): ResultCacheStats {
		return {
			entries: this.entries.size,
			heldBytes: this.heldBytes,
			hits: this.hits,
			misses: this.misses,
			evictions: this.evictions,
			invalidations: this.invalidations,
		};
	}

	get(key: string, vaultRevision: number): T | undefined {
		this.pruneOtherRevisions(vaultRevision);

		const found = this.entries.get(key);
		if (found === undefined) {
			this.misses += 1;
			return undefined;
		}

		this.hits += 1;
		// Delete-then-set is the recency bump: Map iteration order is insertion order.
		this.entries.delete(key);
		this.entries.set(key, found);
		return found.value;
	}

	store(key: string, vaultRevision: number, value: T): boolean {
		// The refusal this module exists to be able to make. An incomplete scan is a fact
		// about a moment, not about the vault, and serving it later would turn a transient
		// condition into a permanently wrong answer.
		if (!value.complete) {
			return false;
		}
		this.pruneOtherRevisions(vaultRevision);

		// A deterministic scan has one answer per key. Storing a second would mean
		// choosing between them, and the cache is not allowed to choose.
		if (this.entries.has(key)) {
			return false;
		}

		const bytes = byteCostOf(value);
		// A result that cannot fit the cache at all is refused, not admitted. Without this the
		// eviction loop below cannot run — it is guarded on a non-empty map — so an oversized
		// entry lands whatever the bound says, and `heldBytes` reports whatever the entry cost.
		// The caller is already scanning, so it already has the answer; the cache exists to make
		// the *second* identical question cheap, and one entry that shares with nothing has no
		// second. Refusing costs a repeat scan and keeps the published bound true.
		if (bytes > this.maxBytes) {
			return false;
		}

		// Evicting before inserting, so the bound holds the moment the entry lands.
		while (this.entries.size > 0 && this.wouldOverflow(bytes)) {
			this.evictOldest();
		}
		this.heldBytes += bytes;
		this.entries.set(key, { revision: vaultRevision, bytes, value });
		while (this.entries.size > this.capacity) {
			this.evictOldest();
		}
		return true;
	}

	/** Whether one more entry of `bytes` would breach the count or byte bound. */
	private wouldOverflow(bytes: number): boolean {
		return this.entries.size >= this.capacity || this.heldBytes + bytes > this.maxBytes;
	}

	/** Drop the least recently used entry. The cache is left untouched when it is empty. */
	private evictOldest(): void {
		const oldest = this.entries.keys().next();
		if (oldest.done) {
			return;
		}
		const entry = this.entries.get(oldest.value);
		this.entries.delete(oldest.value);
		this.heldBytes -= entry?.bytes ?? 0;
		this.evictions += 1;
	}

	clear(): void {
		this.entries.clear();
		this.heldBytes = 0;
	}

	/**
	 * Drop every entry that belongs to a superseded revision.
	 *
	 * Lazily, on every operation, so correctness never depends on a sweeper running: the
	 * revision is checked against the entry's own, so a stale entry cannot be served even
	 * for an instant.
	 */
	private pruneOtherRevisions(vaultRevision: number): void {
		for (const [key, entry] of this.entries) {
			if (entry.revision !== vaultRevision) {
				this.entries.delete(key);
				this.heldBytes -= entry.bytes;
				this.invalidations += 1;
			}
		}
	}
}

/**
 * A cache that stores nothing and answers every lookup with a miss.
 *
 * A factory rather than a class so the value it returns is typed as the **interface**, with
 * the declared signatures: a class whose methods took no parameters would still satisfy
 * `ResultCache`, and a caller holding that class rather than the interface could not pass it
 * arguments. Composing "no cache" has to be as easy to use as composing one.
 */
export function noResultCache<T extends CacheableValue>(): ResultCache<T> {
	return {
		get: () => undefined,
		store: () => false,
		clear: () => {
			// Nothing is held, so there is nothing to clear.
		},
		stats: Object.freeze({
			entries: 0,
			heldBytes: 0,
			hits: 0,
			misses: 0,
			evictions: 0,
			invalidations: 0,
		}),
	};
}

/* ------------------------------------------------------------------------- *
 * Keys
 * ------------------------------------------------------------------------- */

/**
 * Canonical JSON: object keys sorted, so key order in the request cannot fork the key.
 *
 * The reason a plain `JSON.stringify` of the request would not do: `{"status":"active",
 * "owner":"gin"}` and `{"owner":"gin","status":"active"}` are the same filter, and a
 * cache that treated them as two questions would miss exactly the overlapping lookups
 * swarm agents produce. Arrays keep their order, because `[a, b]` and `[b, a]` are
 * different tag sets and there is no reason to pretend otherwise.
 *
 * Values are the caller's own — a query, a path prefix, a tag — so this is not a place
 * that needs to escape anything: it is composed into a key, never parsed back.
 */
export function canonicalKey(parts: Readonly<Record<string, unknown>>): string {
	return JSON.stringify(canonicalise(parts));
}

/** Recursively sort object keys. Arrays are copied in order; scalars pass through. */
function canonicalise(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(canonicalise);
	}
	if (typeof value === 'object' && value !== null) {
		const source = value as Record<string, unknown>;
		const sorted: Record<string, unknown> = {};
		for (const name of Object.keys(source).sort()) {
			sorted[name] = canonicalise(source[name]);
		}
		return sorted;
	}
	return value;
}
