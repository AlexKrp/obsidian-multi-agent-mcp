import { describe, expect, it, vi } from 'vitest';

import {
	ChangeJournal,
	DEFAULT_JOURNAL_CAPACITY,
	type JournalActor,
	type JournalPage,
	type JournalOperation,
} from '../../src/core/journal.js';

const ANON: JournalActor = {
	actorId: 'anonymous',
	parentId: null,
	tier: 'anonymous',
	clientId: null,
	sessionId: null,
};

function agent(actorId: string): JournalActor {
	return { actorId, parentId: 'cred_parent', tier: 'session', clientId: 'probe/1.0', sessionId: `s-${actorId}` };
}

function record(
	operation: JournalOperation,
	actor: JournalActor = ANON,
	overrides: Partial<{ path: string | null; code: 'INVALID_PATH' | 'RATE_LIMITED' }> = {},
) {
	return {
		operation,
		actor,
		path: overrides.path ?? 'Projects/Roadmap.md',
		result: 'refused' as const,
		code: overrides.code ?? ('INVALID_PATH' as const),
	};
}

describe('append', () => {
	it('assigns a monotonic, gapless sequence', () => {
		const journal = new ChangeJournal();

		expect(journal.append(record('request_rejected'), 1).sequence).toBe(1);
		expect(journal.append(record('request_rejected'), 2).sequence).toBe(2);
		expect(journal.append(record('request_rejected'), 3).sequence).toBe(3);
	});

	it('freezes the entry and its nested objects', () => {
		const journal = new ChangeJournal();
		const entry = journal.append(record('request_rejected'), 1);

		// A journal that a caller can mutate after the fact is not append-only, and
		// undo reads these entries back.
		expect(Object.isFrozen(entry)).toBe(true);
		expect(Object.isFrozen(entry.actor)).toBe(true);
		expect(Object.isFrozen(entry.detail)).toBe(true);
	});

	it('stamps the supplied time rather than reading a clock', () => {
		const journal = new ChangeJournal();

		expect(journal.append(record('request_rejected'), 1_700_000_000_000).at).toBe(
			1_700_000_000_000,
		);
	});

	it('records a refused operation with its code and an accepted one without', () => {
		const journal = new ChangeJournal();
		const refused = journal.append(record('request_rejected'), 1);
		const accepted = journal.append(
			{ operation: 'write_applied', actor: ANON, path: 'A.md', result: 'accepted' },
			2,
		);

		expect(refused.code).toBe('INVALID_PATH');
		expect(accepted.code).toBeNull();
	});

	it('rejects a capacity that is not a positive integer', () => {
		expect(() => new ChangeJournal({ capacity: 0 })).toThrow(RangeError);
		expect(() => new ChangeJournal({ capacity: 1.5 })).toThrow(RangeError);
		expect(DEFAULT_JOURNAL_CAPACITY).toBeGreaterThan(0);
	});
});

describe('bounded growth', () => {
	it('drops the oldest entries and says so', () => {
		const journal = new ChangeJournal({ capacity: 3 });
		for (let i = 1; i <= 5; i += 1) {
			journal.append(record('request_rejected'), i);
		}

		expect(journal.length).toBe(3);
		expect(journal.discardedCount()).toBe(2);
		const page = journal.query({ limit: 10 });
		// A reader must be able to tell that what it has is not everything.
		expect(page.truncated).toBe(true);
		expect(page.entries.map((e) => e.sequence)).toEqual([5, 4, 3]);
	});

	it('keeps the sequence monotonic across a truncation', () => {
		const journal = new ChangeJournal({ capacity: 2 });
		for (let i = 1; i <= 4; i += 1) {
			journal.append(record('request_rejected'), i);
		}

		const sequences = journal.query({ limit: 10 }).entries.map((e) => e.sequence);
		expect(sequences).toEqual([4, 3]);
	});

	it('evicts without shifting an array', () => {
		// The behaviour above is identical either way, so it cannot tell the two
		// implementations apart — which is exactly why this test exists.
		// `docs/internal/audit-repository.md` R-014: eviction used `Array#shift`, so every append past
		// capacity memmoved the whole tail, and `POST /v1/context` journals every served read on
		// the one event loop the user is typing in. The store is keyed on sequence now, so
		// eviction is a `Map#delete`.
		//
		// Reverting to an array fails this test and passes every other one in the file.
		const shift = vi.spyOn(Array.prototype, 'shift');
		try {
			const journal = new ChangeJournal({ capacity: 4 });
			for (let i = 1; i <= 40; i += 1) {
				journal.append(record('request_rejected'), i);
			}
			expect(journal.length).toBe(4);
			expect(shift).not.toHaveBeenCalled();
		} finally {
			shift.mockRestore();
		}
	});

	it('reports truncated=false when nothing was discarded', () => {
		const journal = new ChangeJournal({ capacity: 10 });
		journal.append(record('request_rejected'), 1);

		expect(journal.query({ limit: 10 }).truncated).toBe(false);
	});
});

describe('query', () => {
	const seeded = (): ChangeJournal => {
		const journal = new ChangeJournal();
		journal.append(record('request_rejected', agent('cred_a'), { path: 'A.md' }), 1);
		journal.append(record('request_rejected', agent('cred_b'), { path: 'B.md' }), 2);
		journal.append(record('request_rejected', agent('cred_a'), { path: 'A.md' }), 3);
		return journal;
	};

	it('returns the newest page first', () => {
		const page = seeded().query({ limit: 2 });

		expect(page.entries.map((e) => e.sequence)).toEqual([3, 2]);
	});

	it('filters by credential', () => {
		const page = seeded().query({ limit: 10, credentialId: 'cred_a' });

		expect(page.entries.map((e) => e.actor.actorId)).toEqual(['cred_a', 'cred_a']);
	});

	it('filters by path and by operation', () => {
		const journal = seeded();
		journal.append(record('undo_applied', agent('cred_a'), { path: 'A.md' }), 4);

		expect(journal.query({ limit: 10, path: 'A.md' }).entries).toHaveLength(3);
		expect(journal.query({ limit: 10, operation: 'undo_applied' }).entries).toHaveLength(1);
	});

	it('excludes the cursor entry itself and everything newer', () => {
		const journal = seeded();
		const first = journal.query({ limit: 1 });
		expect(first.entries.map((e) => e.sequence)).toEqual([3]);

		// The cursor names the oldest entry already returned, so the next page is
		// strictly older — exclusive and gapless, which walking forward is not.
		const second = journal.query({ limit: 1, afterSequence: first.nextAfterSequence ?? 0 });
		expect(second.entries.map((e) => e.sequence)).toEqual([2]);
	});

	it('reports a next cursor only while older entries remain', () => {
		const journal = seeded();
		const page = journal.query({ limit: 2 });

		expect(page.nextAfterSequence).not.toBeNull();
		// The cursor is exclusive, so paging with it cannot repeat an entry.
		const next = journal.query({ limit: 2, afterSequence: page.nextAfterSequence ?? 0 });
		expect(next.entries.map((e) => e.sequence)).toEqual([1]);
		expect(next.nextAfterSequence).toBeNull();
	});

	it('walks the whole journal exactly once with no gap and no repeat', () => {
		const journal = new ChangeJournal();
		for (let i = 1; i <= 7; i += 1) {
			journal.append(record('request_rejected'), i);
		}

		const seen: number[] = [];
		// `exactOptionalPropertyTypes` means "a number or absent", not "a number or
		// undefined", so the first page omits the key rather than passing undefined.
		let cursor: number | null = null;
		for (let guard = 0; guard < 10; guard += 1) {
			const page: JournalPage =
				cursor === null ? journal.query({ limit: 3 }) : journal.query({ limit: 3, afterSequence: cursor });
			seen.push(...page.entries.map((e) => e.sequence));
			if (page.nextAfterSequence === null) break;
			cursor = page.nextAfterSequence;
		}

		expect(seen).toEqual([7, 6, 5, 4, 3, 2, 1]);
		expect([...new Set(seen)]).toHaveLength(seen.length);
	});

	it('returns an empty page rather than throwing on an unknown filter', () => {
		const page = seeded().query({ limit: 10, credentialId: 'nobody' });

		expect(page.entries).toEqual([]);
		expect(page.nextAfterSequence).toBeNull();
	});

	it('rejects a limit that is not a positive integer', () => {
		expect(() => seeded().query({ limit: 0 })).toThrow(RangeError);
		expect(() => seeded().query({ limit: -1 })).toThrow(RangeError);
	});
});

describe('at', () => {
	it('finds an entry by sequence and reports a discarded one as absent', () => {
		const journal = new ChangeJournal({ capacity: 2 });
		journal.append(record('request_rejected'), 1);
		const second = journal.append(record('request_rejected'), 2);
		journal.append(record('request_rejected'), 3);

		expect(journal.at(second.sequence)?.sequence).toBe(2);
		// An entry evicted by the capacity bound is gone, not stale-but-present: undo
		// must not be offered a reference that cannot be honoured.
		expect(journal.at(1)).toBeUndefined();
	});
});

describe('attribution', () => {
	it('keeps the server-side identity separate from the untrusted hints', () => {
		const journal = new ChangeJournal();
		const entry = journal.append(record('request_rejected', agent('cred_7f3a')), 1);

		expect(entry.actor.actorId).toBe('cred_7f3a');
		expect(entry.actor.tier).toBe('session');
		// Hints are recorded because they are useful for debugging, and named untrusted
		// because an agent supplied them and must not be able to set actorId.
		expect(entry.actor.clientId).toBe('probe/1.0');
		expect(entry.actor.sessionId).toBe('s-cred_7f3a');
	});
});

describe('a served context read', () => {
	const read = {
		actor: agent('cred_7f3a'),
		path: 'Projects/Roadmap.md',
		purpose: 'summarize current state and dependencies',
		include: ['properties', 'neighbours'] as const,
		returnedBytes: 18340,
		returnedItems: 3,
		omitted: 1,
	};

	it('is labelled as a read, not as a write or a refusal', () => {
		const journal = new ChangeJournal();
		const entry = journal.recordContextRead(read, 1);

		// The load-bearing assertion. Every one of the original five operations would have
		// been a false label, and `write_applied` in particular would have put a retrieval
		// into the substrate undo replays.
		expect(entry.operation).toBe('context_served');
		expect(entry.result).toBe('accepted');
		expect(entry.code).toBeNull();
	});

	it('keeps the sequence ordering with the writes around it', () => {
		const journal = new ChangeJournal();
		journal.append(record('write_applied', agent('cred_1')), 1);
		const served = journal.recordContextRead(read, 2);
		journal.append(record('write_applied', agent('cred_1')), 3);

		// Gapless across the read, which is what makes the sequence an ordering of
		// everything that happened rather than of only the writes.
		expect(served.sequence).toBe(2);
		expect(journal.at(3)?.operation).toBe('write_applied');
	});

	it('records why, what was asked for, and what it cost', () => {
		const journal = new ChangeJournal();
		const entry = journal.recordContextRead(read, 1);

		expect(entry.path).toBe('Projects/Roadmap.md');
		expect(entry.detail).toEqual({
			purpose: 'summarize current state and dependencies',
			// Joined, because `detail` holds scalars by declaration. The vocabulary is
			// recoverable from the operation and the doc, so the join is not a loss.
			include: 'properties,neighbours',
			returned_bytes: 18340,
			returned_items: 3,
			omitted: 1,
		});
	});

	it('is filterable by its own operation, like every other member', () => {
		const journal = new ChangeJournal();
		journal.append(record('write_applied', agent('cred_1')), 1);
		journal.recordContextRead(read, 2);

		const page = journal.query({ operation: 'context_served', limit: 10 });

		expect(page.entries).toHaveLength(1);
		expect(page.entries[0]?.operation).toBe('context_served');
	});

	it('does not attribute the read to a write, so an undo replay skips it', () => {
		const journal = new ChangeJournal();
		journal.append(record('write_applied', agent('cred_1')), 1);
		journal.recordContextRead(read, 2);
		journal.append(record('write_applied', agent('cred_1')), 3);

		// What an undo walk collects. A read that leaked into this set would be replayed as
		// though it were a change to undo.
		const writes = journal.query({ operation: 'write_applied', limit: 10 });
		expect(writes.entries.map((entry) => entry.sequence)).toEqual([3, 1]);
	});
});
/**
 * `truncated` is a fact about a page, not about the journal.
 *
 * `docs/internal/audit-repository.md` R-008: it was `this.discarded > 0`, a process-lifetime flag, so
 * once anything had ever been evicted every page claimed to be partial forever — including
 * pages whose window could not have reached a dropped entry. An agent learns to ignore a
 * flag that is always raised, and then a real truncation costs it nothing.
 */
describe('truncation names the region that is missing', () => {
	function journalAt(capacity: number, appended: number): ChangeJournal {
		const journal = new ChangeJournal({ capacity });
		for (let index = 1; index <= appended; index += 1) {
			journal.append(record('request_rejected', ANON, { path: `Note ${String(index)}.md` }), index);
		}
		return journal;
	}

	it('reports no truncation while nothing has been discarded', () => {
		const page = journalAt(10, 3).query({ limit: 10 });

		expect(page.truncated).toBe(false);
		expect(page.discardedBefore).toBeNull();
	});

	it('names the newest discarded sequence, so a caller knows where the history stops', () => {
		// Eight appended into a bound of three: sequences 1..5 were dropped. `5` is the first
		// sequence a caller cannot ask for, which is more use than "something is missing".
		const page = journalAt(3, 8).query({ limit: 2 });

		expect(page.truncated).toBe(true);
		expect(page.discardedBefore).toBe(5);
		expect(page.entries.map((entry) => entry.sequence)).toEqual([8, 7]);
	});

	it('keeps the boundary fixed as more entries arrive', () => {
		const journal = journalAt(3, 8);
		const first = journal.query({ limit: 1 }).discardedBefore;
		journal.append(record('request_rejected', ANON, { path: 'Note 9.md' }), 9);
		journal.append(record('request_rejected', ANON, { path: 'Note 10.md' }), 10);

		// It moves *down* as the bound pushes the window forward — never up, so a caller
		// holding an older boundary is never told the gap closed.
		expect(journal.query({ limit: 1 }).discardedBefore).toBeGreaterThan(first ?? 0);
	});
});
