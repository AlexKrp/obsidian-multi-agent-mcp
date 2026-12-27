/**
 * The change journal.
 *
 * Not a log. With concurrent writers, undo is only well defined if the journal is
 * ordered and complete — so the format is settled here, before the first write ships,
 * because existing entries cannot be backfilled with the sequence and identity data
 * that make undo sound. See docs/internal/concurrency.md.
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

import type { ContextInclude } from './context/includes.js';
import type { ErrorCode } from '../types.js';

/**
 * What one context read records for audit.
 *
 * **Here, beside the journal, rather than in `core/context/service.ts`.** It is what this module
 * writes, and it is the parameter of the port below — so it belongs with the thing that consumes
 * it. It sat in the assembler because that is where the record is *built*, which forced the
 * journal to import its own consumer to name its own type.
 *
 * The `include` field is a `ContextInclude` from `./context/includes.js` rather than a plain
 * string, which is why the vocabulary is its own module: it is a fact about the **contract**,
 * shared by the request schema, the assembler, and this entry, and importing either end to reach
 * it would have reintroduced the cycle in the other direction.
 */
export interface ContextReadRecord {
	/**
	 * Who asked, as the check chain resolved them.
	 *
	 * Required, and not defaulted to an anonymous sentinel, because a read journal that cannot
	 * name its reader is not an audit record: "why was this note read" and "who read it" are the
	 * two questions the entry exists to answer, and answering only the first is how a log
	 * becomes a log. `docs/internal/security.md` requires actor identity on every journal entry for the
	 * same reason. Phase 1's caller is the anonymous identity, and that is a real identity
	 * rather than a placeholder — see `ANONYMOUS_CREDENTIAL_ID`.
	 */
	readonly actor: JournalActor;
	readonly path: string;
	readonly purpose: string;
	readonly include: readonly ContextInclude[];
	readonly returnedBytes: number;
	readonly returnedItems: number;
	readonly omitted: number;
}

/**
 * The journal seam a context assembler needs.
 *
 * ## Why this is a port and not `ChangeJournal`
 *
 * A served read is not a `request_rejected` (nothing was refused), not a `write_planned`, and
 * above all not a `write_applied`. None of the original five operations is an honest label for
 * one, and the journal is the coordination substrate `undo` is defined against — an entry there
 * that misdescribes what happened cannot be told apart from a real one afterwards.
 *
 * So a sixth operation, `context_served`, was added to `JOURNAL_OPERATIONS` above. That is
 * additive — it widens `GET /v1/audit`'s `operation` enum with a value no existing filter
 * matched — so it is not a breaking change, and the committed OpenAPI document regenerates from
 * it rather than being edited.
 *
 * **The port stays anyway**, for one reason: required rather than optional. A journal dependency
 * a caller may omit makes "purpose is recorded" true only when somebody remembered, which is not
 * a property. It also keeps the assembler independent of the journal's storage, so the assembler
 * can be tested without one.
 */
export interface ContextJournal {
	recordContextRead(record: ContextReadRecord, nowMs: number): void;
}

/**
 * Operations the journal can name. Closed, so a filter is exhaustive.
 *
 * ## Why `context_served` is here and was worth adding
 *
 * `POST /v1/context` declares `purpose` and docs/internal/context-retrieval.md requires it to be
 * recorded, so a served read needs an honest label. Every existing member would have been
 * a false one: nothing was refused (`request_rejected`), and nothing was planned, applied,
 * rejected, or undone. Recording the read under a write operation would have been the
 * worst of the options rather than a harmless one, because the journal is the substrate
 * `undo` is defined against — an entry that misdescribes what happened cannot be told apart
 * from a real one after the fact, and a reader filtering `write_applied` would be reading
 * retrievals as writes.
 *
 * Adding a member is additive in the sense `task contract:check` enforces: it widens
 * `GET /v1/audit`'s `operation` enum with a value no existing filter matched, so no
 * previously-valid response changes. Every member is still a noun phrase in the same
 * `<subject>_<past-participle>` shape, which is what keeps the list readable as a set.
 *
 * ## Reads never push out writes
 *
 * The window here is bounded and in memory. Changes are kept apart from it, on disk and with their
 * own retention, and joined in when the journal is read. See `DurableChanges`.
 */
export const JOURNAL_OPERATIONS = [
	'request_rejected',
	'write_planned',
	'write_applied',
	'write_rejected',
	'write_unknown',
	'undo_applied',
	'context_served',
	'session_opened',
	/** The user allowed a session to change notes, or did not. */
	'session_decided',
] as const;

export type JournalOperation = (typeof JOURNAL_OPERATIONS)[number];

/**
 * Who did it.
 *
 * `actorId` is never null and never filled from a request. A refused login has no session to
 * name, so it is recorded under the anonymous sentinel with `tier: 'anonymous'`.
 */
export interface JournalActor {
	/** Server-side identity: the session's id, or `ANONYMOUS_CREDENTIAL_ID` when nobody was identified. */
	readonly actorId: string;
	/** Server-side: the role credential that opened the session. Null for any other actor. */
	readonly parentId: string | null;
	/** `user` is the person, acting in the settings tab. */
	readonly tier: 'scoped' | 'session' | 'anonymous' | 'user';
	/** Untrusted agent hint. Never used for attribution. */
	readonly clientId: string | null;
	/** Untrusted agent hint. Never used for attribution. */
	readonly sessionId: string | null;
}

/** One immutable entry. Nothing is ever mutated after `append` returns it. */
export interface JournalEntry {
	/** Monotonic, assigned under the caller's synchronous block. A gap is normal after a restart; a repeat is a bug. */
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
	/**
	 * The newest sequence ever discarded, or `null` when nothing has been.
	 *
	 * Where the history stops. Everything at or below this sequence is gone, so it is the
	 * first sequence a caller cannot ask for — and, unlike `truncated`, it says something
	 * actionable. `docs/internal/audit-repository.md` R-008.
	 */
	readonly discardedBefore: number | null;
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

/** Numbers set aside at a time, so a restart never hands one out twice. */
const SEQUENCE_BLOCK = 1_000;

/** The changes kept on disk. They share this journal's sequence, and not its bound. */
export interface DurableChanges {
	/** The highest number an earlier run may have used. */
	readonly usedThrough: number;
	/** Oldest first. */
	entries(): readonly JournalEntry[];
	/** Record, before returning, that numbers up to this one may be used. */
	reserve(through: number): void;
}

/**
 * An append-only journal with a bounded tail.
 *
 * Sequence assignment, storage, and eviction all happen in one synchronous block with
 * no `await` between them, which is what makes "check then append" unnecessary: the
 * runtime is single-threaded, so no other append can interleave.
 */
export class ChangeJournal implements ContextJournal {
	/**
	 * Keyed on sequence rather than an array, because eviction from the front of an array is
	 * O(n) and `POST /v1/context` journals every served read — `docs/internal/audit-repository.md` R-014
	 * put thousands of full-array shifts on the hottest write path in the process, all on the
	 * one event loop the user is typing in.
	 *
	 * `Map` insertion order is the order entries were appended, so this *is* the old array's
	 * ordering and every read sees the same sequence it saw before. Same trick
	 * `LruResultCache` and `RateLimiter` already use, for the same reason.
	 */
	private readonly entries = new Map<number, JournalEntry>();
	private readonly capacity: number;
	private nextSequence = 1;
	private discarded = 0;
	/**
	 * The newest sequence ever discarded, or `0` when none has been.
	 *
	 * `docs/internal/audit-repository.md` R-008: a bare count made `truncated` a sticky global flag, so
	 * once anything had ever been evicted **every** page reported a partial answer forever —
	 * including a page whose window could not have reached a discarded entry. This sequence is
	 * what lets `query` ask the question that matters: could *this* page have seen one?
	 */
	private discardedThrough = 0;
	private durable: DurableChanges | null = null;
	private reserved = 0;

	constructor(options: JournalOptions = { capacity: DEFAULT_JOURNAL_CAPACITY }) {
		if (!Number.isInteger(options.capacity) || options.capacity < 1) {
			throw new RangeError(
				`journal capacity must be a positive integer, received ${String(options.capacity)}`,
			);
		}
		this.capacity = options.capacity;
	}

	/** Continue after an earlier run. Called once, before the first append. */
	attach(durable: DurableChanges): void {
		this.durable = durable;
		this.nextSequence = Math.max(this.nextSequence, durable.usedThrough + 1);
		// What an earlier run held only in memory is gone, and a reader has to be told.
		this.discardedThrough = durable.usedThrough;
	}

	/** The next number, for an entry kept somewhere else. */
	takeSequence(): number {
		const sequence = this.nextSequence;
		this.nextSequence += 1;
		if (sequence > this.reserved) {
			const through = sequence + SEQUENCE_BLOCK - 1;
			try {
				this.durable?.reserve(through);
				this.reserved = through;
			} catch {
				// A refusal still has to be recorded on a full disk. The next number tries again.
			}
		}
		return sequence;
	}

	reservedThrough(): number {
		return Math.max(this.reserved, this.nextSequence - 1);
	}

	/**
	 * Append one entry and return it frozen.
	 *
	 * `nowMs` is a parameter rather than a clock read so the journal stays pure enough to
	 * test without a fake timer, and so a caller can stamp a request's own arrival time.
	 */
	append(record: JournalRecord, nowMs: number): JournalEntry {
		const entry: JournalEntry = Object.freeze({
			sequence: this.takeSequence(),
			at: nowMs,
			operation: record.operation,
			actor: Object.freeze({ ...record.actor }),
			path: record.path,
			result: record.result,
			code: record.code ?? null,
			detail: Object.freeze({ ...(record.detail ?? {}) }),
		});

		this.entries.set(entry.sequence, entry);

		// Bounded by dropping the oldest. A gap in what a reader can see is announced by
		// `truncated`, never silent.
		// Oldest first, and `Map` iterates in insertion order, so the first key is the oldest
		// entry. `delete` is O(1) where `Array#shift` was O(capacity).
		while (this.entries.size > this.capacity) {
			const oldest = this.entries.keys().next();
			if (oldest.done === true) {
				break;
			}
			this.entries.delete(oldest.value);
			this.discarded += 1;
			this.discardedThrough = Math.max(this.discardedThrough, oldest.value);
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

		// A loop over `.values()` rather than `.filter()` on an array: no intermediate array,
		// which is the whole reason the store is a `Map` and not an array with a head offset.
		const matched: JournalEntry[] = [];
		const changes = this.durable?.entries() ?? [];
		const all = [...this.entries.values(), ...changes].sort((left, right) => left.sequence - right.sequence);
		for (const entry of all) {
			if (before !== undefined && entry.sequence >= before) {
				continue;
			}
			if (!matchesActor(entry, query.credentialId)) {
				continue;
			}
			if (query.path !== undefined && entry.path !== query.path) {
				continue;
			}
			if (query.operation !== undefined && entry.operation !== query.operation) {
				continue;
			}
			matched.push(entry);
		}

		// Newest `limit` of what is older than the cursor, presented newest-first.
		const page = matched.slice(-limit).reverse();
		const oldestShown = page[page.length - 1];

		return Object.freeze({
			entries: Object.freeze(page),
			// Null once the page reached the oldest retained entry: nothing older exists.
			nextAfterSequence:
				oldestShown === undefined || matched.length <= limit ? null : oldestShown.sequence,
			// True whenever anything has been dropped, and that is **correct rather than
			// sticky**: the window is `sequence < before` with no lower bound, so a discarded
			// entry could always have matched this page's filter. A page can only be proven
			// complete by knowing the filters of entries that no longer exist, which is the
			// same as not having discarded them.
			//
			// `docs/internal/audit-repository.md` R-008 proposed deriving this per query. That is not
			// derivable from the query shape, and the attempt to derive it is why this comment
			// exists. What *is* achievable — and what the same finding got half right — is
			// saying *what region is missing*, which `discardedBefore` carries: the newest
			// sequence ever dropped. An agent can then ask for the pages above it and knows
			// exactly where the history stops, instead of being told only that it is
			// incomplete.
			truncated: this.discardedThrough > 0,
			discardedBefore: this.discardedThrough > 0 ? this.discardedThrough : null,
			retained: all.length,
		});
	}

	/** The entry with this sequence, or undefined. Backs the undo reference. */
	at(sequence: number): JournalEntry | undefined {
		return this.entries.get(sequence);
	}

	/**
	 * Append a served `POST /v1/context` read, satisfying core's `ContextJournal` port.
	 *
	 * ## Why the port is bound here rather than adapted at the edge
	 *
	 * `ContextJournal` is declared in `src/core/context/service.ts` and this module imports
	 * nothing from it, so the relationship is structural rather than a declared one: the
	 * `satisfies` clause below is what makes the compiler check it. The alternative — an
	 * adapter object built in the HTTP adapter — would be a second journal with the same
	 * contents and no guarantee the two agree.
	 *
	 * ## `purpose` is stored, and stored bounded
	 *
	 * `purpose` is the reason a note was read, which is the entire reason this entry exists.
	 * It arrives already bounded at 512 characters by `requirePurpose`, and
	 * `JournalEntry.detail` is a bounded free-form record, so nothing unbounded is stored and
	 * nothing unbounded is later served back by `GET /v1/audit`.
	 *
	 * `include` is joined rather than nested, because `detail` values are scalars by
	 * declaration. A comma-joined list is a lossy encoding of a vocabulary the entry already
	 * names in its `operation`, and the alternative — widening `detail` to hold arrays —
	 * would change a field every existing entry shares.
	 *
	 * ## `result` is `accepted`
	 *
	 * A served read is not a refusal, and the alternative value would tell `GET /v1/audit`
	 * that a successful retrieval was declined. `code` stays `null` for the same reason.
	 */
	recordContextRead(record: ContextReadRecord, nowMs: number): JournalEntry {
		return this.append(
			{
				operation: 'context_served',
				actor: record.actor,
				path: record.path,
				result: 'accepted',
				code: null,
				detail: {
					purpose: record.purpose,
					include: record.include.join(','),
					returned_bytes: record.returnedBytes,
					returned_items: record.returnedItems,
					omitted: record.omitted,
				},
			},
			nowMs,
		);
	}

	/** How many entries were discarded to stay within capacity. */
	discardedCount(): number {
		return this.discarded;
	}

	get length(): number {
		return this.entries.size;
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