/**
 * The change journal.
 *
 * Not a log. With concurrent writers, undo is only well defined if the journal is
 * ordered and complete — so the format is settled here, before the first write ships,
 * because existing entries cannot be backfilled with the sequence and identity data
 * that make undo sound. See docs/concurrency.md.
 *
 * Three properties are load-bearing and each one is enforced rather than documented:
 *
 * - **Append-only, monotonically sequenced.** `sequence` is assigned under the caller's
 *   own synchronous block, so two concurrent appends cannot receive the same number. A
 *   journal with a gap or a duplicate cannot be replayed, and replay is what undo is.
 * - **`actor_id` is server-side.** It comes from the resolved credential and is never
 *   accepted from a request. If an agent could set it, "which agent changed this" would
 *   be unanswerable and revocation would mean nothing. `client_id` and `session_id` are
 *   agent-supplied *hints* and are marked untrusted because they are.
 * - **Bounded, and bounded by dropping the oldest.** Unbounded growth in a plugin that
 *   runs for months is a slow leak in the user's vault. Truncation is visible: the
 *   journal reports whether its oldest entries were discarded, so a reader can tell that
 *   what it has is not everything.
 *
 * Phase 1 journals *rejected requests only*. There are no writes yet, so an append-only
 * record of refusals is what there honestly is to record — and an endpoint that is never
 * empty is better than one that lies.
 *
 * This module imports nothing from `obsidian`.
 */

import type { ErrorCode } from '../types.js';

/** Operations the journal can name. Closed, so a filter is exhaustive. */
export const JOURNAL_OPERATIONS = [
	'request_rejected',
	'write_planned',
	'write_applied',
	'write_rejected',
	'undo_applied',
] as const;

export type JournalOperation = (typeof JOURNAL_OPERATIONS)[number];

/**
 * Who did it.
 *
 * `actorId` is null only while no credential system exists. It is never filled from a
 * request: the anonymous caller is a real identity in Phase 1, and pretending otherwise
 * would put a placeholder in the field that undo depends on.
 */
export interface JournalActor {
	/** Server-side identity. `ANONYMOUS_CREDENTIAL_ID` until credentials ship. */
	readonly actorId: string;
	readonly tier: 'scoped' | 'session' | 'anonymous';
	/** Untrusted agent hint. Never used for attribution. */
	readonly clientId: string | null;
	/** Untrusted agent hint. Never used for attribution. */
	readonly sessionId: string | null;
}

/** One immutable entry. Nothing is ever mutated after `append` returns it. */
export interface JournalEntry {
	/** Monotonic, gapless, assigned under the caller's synchronous block. */
	readonly sequence: number;
	/** Epoch milliseconds, supplied by the caller: this module has no clock. */
	readonly at: number;
	readonly operation: JournalOperation;
	readonly actor: JournalActor;
	/** Vault path, or null for an entry about no particular file. */
	readonly path: string | null;
	readonly result: 'accepted' | 'refused';
	/** The stable error code when refused; null otherwise. */
	readonly code: ErrorCode | null;
	/** Free-form, bounded, never a credential value. */
	readonly detail: Readonly<Record<string, string | number | boolean | null>>;
}

export interface JournalQuery {
	readonly credentialId?: string;
	readonly path?: string;
	readonly operation?: JournalOperation;
	/** Exclusive lower bound: return entries with `sequence` greater than this. */
	readonly afterSequence?: number;
	readonly limit: number;
}

export interface JournalPage {
	readonly entries: readonly JournalEntry[];
	/** Pass back as `afterSequence`. Null when this is the last page. */
	readonly nextAfterSequence: number | null;
	/** True when older entries were discarded to stay within the bound. */
	readonly truncated: boolean;
	readonly retained: number;
}

export interface JournalOptions {
	/** Entries retained. Oldest are discarded first. */
	readonly capacity: number;
}

/**
 * The default capacity.
 *
 * Large enough that a debugging session covers a whole working day, small enough that
 * ten agents writing for a month cannot grow it without limit.
 */
export const DEFAULT_JOURNAL_CAPACITY = 5_000;

/** What `record` needs. The result is what the journal stores, minus its own metadata. */
export interface JournalRecord {
	readonly operation: JournalOperation;
	readonly actor: JournalActor;
	readonly path: string | null;
	readonly result: 'accepted' | 'refused';
	readonly code?: ErrorCode | null;
	readonly detail?: Readonly<Record<string, string | number | boolean | null>>;
}

/**
 * An append-only journal with a bounded tail.
 *
 * Sequence assignment, storage, and eviction all happen in one synchronous block with
 * no `await` between them, which is what makes "check then append" unnecessary: the
 * runtime is single-threaded, so no other append can interleave.
 */
export class ChangeJournal {
	private readonly entries: JournalEntry[] = [];
	private readonly capacity: number;
	private nextSequence = 1;
	private discarded = 0;

	constructor(options: JournalOptions = { capacity: DEFAULT_JOURNAL_CAPACITY }) {
		if (!Number.isInteger(options.capacity) || options.capacity < 1) {
			throw new RangeError(
				`journal capacity must be a positive integer, received ${String(options.capacity)}`,
			);
		}
		this.capacity = options.capacity;
	}

	/**
	 * Append one entry and return it frozen.
	 *
	 * `nowMs` is a parameter rather than a clock read so the journal stays pure enough to
	 * test without a fake timer, and so a caller can stamp a request's own arrival time.
	 */
	append(record: JournalRecord, nowMs: number): JournalEntry {
		const entry: JournalEntry = Object.freeze({
			sequence: this.nextSequence,
			at: nowMs,
			operation: record.operation,
			actor: Object.freeze({ ...record.actor }),
			path: record.path,
			result: record.result,
			code: record.code ?? null,
			detail: Object.freeze({ ...(record.detail ?? {}) }),
		});

		this.nextSequence += 1;
		this.entries.push(entry);

		// Bounded by dropping the oldest. A gap in what a reader can see is announced by
		// `truncated`, never silent.
		while (this.entries.length > this.capacity) {
			this.entries.shift();
			this.discarded += 1;
		}

		return entry;
	}

	/**
	 * The most recent page, newest first.
	 *
	 * Newest-first because the common question is "what just happened", and because a
	 * bounded journal is most useful at its live edge — the oldest entries are the ones
	 * most likely already discarded.
	 *
	 * ## The cursor walks backwards, and that is load-bearing
	 *
	 * `afterSequence` names the **oldest entry already returned**, and the next page is
	 * everything strictly *older* than it. The naive alternative — "everything newer than
	 * the cursor" — returns the same page twice, because the newest entry of page one is
	 * newer than the oldest entry of page one. Paging a descending list backwards is the
	 * only direction in which a cursor is exclusive and gapless at the same time.
	 */
	query(query: JournalQuery): JournalPage {
		const limit = normaliseLimit(query.limit);
		const before = query.afterSequence;

		const matched = this.entries.filter(
			(entry) =>
				(before === undefined || entry.sequence < before) &&
				matchesActor(entry, query.credentialId) &&
				(query.path === undefined || entry.path === query.path) &&
				(query.operation === undefined || entry.operation === query.operation),
		);

		// Newest `limit` of what is older than the cursor, presented newest-first.
		const page = matched.slice(-limit).reverse();
		const oldestShown = page[page.length - 1];

		return Object.freeze({
			entries: Object.freeze(page),
			// Null once the page reached the oldest retained entry: nothing older exists.
			nextAfterSequence:
				oldestShown === undefined || matched.length <= limit ? null : oldestShown.sequence,
			truncated: this.discarded > 0,
			retained: this.entries.length,
		});
	}

	/** The entry with this sequence, or undefined. Backs the undo reference. */
	at(sequence: number): JournalEntry | undefined {
		return this.entries.find((entry) => entry.sequence === sequence);
	}

	/** How many entries were discarded to stay within capacity. */
	discardedCount(): number {
		return this.discarded;
	}

	get length(): number {
		return this.entries.length;
	}
}

function matchesActor(entry: JournalEntry, credentialId: string | undefined): boolean {
	return credentialId === undefined || entry.actor.actorId === credentialId;
}

function normaliseLimit(limit: number): number {
	if (!Number.isInteger(limit) || limit < 1) {
		throw new RangeError(`journal limit must be a positive integer, received ${String(limit)}`);
	}
	return limit;
}