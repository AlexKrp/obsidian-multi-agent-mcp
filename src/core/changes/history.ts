/**
 * The record of what was changed: what a stored change holds, and the port to where it is kept.
 *
 * Core may not touch files, so the store itself is `src/integrations/change-store.ts`.
 */

import type { JournalActor, JournalEntry } from '../journal.js';
import type { OperationType } from './operations.js';

/** `unknown`: Obsidian stopped halfway, and the note now matches neither side of the change. */
export const CHANGE_OUTCOMES = ['applied', 'conflict', 'failed', 'unknown'] as const;
export type ChangeOutcome = (typeof CHANGE_OUTCOMES)[number];

/** What is stored before the note is touched. A null revision means there is no note on that side. */
export interface ChangeIntent {
	readonly change: string;
	readonly operation: OperationType | 'undo';
	readonly path: string;
	/** Where the note goes, for a move. Null for everything else. */
	readonly to: string | null;
	readonly before: string | null;
	readonly after: string | null;
	readonly actor: JournalActor;
	readonly key: string;
	readonly requestId: string;
	/** The change this one undoes, or null. */
	readonly undoes: string | null;
}

export interface ChangeRecord extends ChangeIntent {
	readonly sequence: number;
	readonly at: number;
	readonly outcome: ChangeOutcome;
}

export interface ChangeHistory {
	/** Why nothing can be written now, in words for the user, or null. */
	problem(): string | null;
	/** Every settled change still kept, oldest first. */
	changes(): readonly ChangeRecord[];
	/** Store the intent and the old text, and return only when both are on disk. */
	begin(intent: ChangeIntent, oldText: string | null): Promise<void>;
	finish(change: string, outcome: ChangeOutcome): Promise<ChangeRecord>;
	/** The text with this revision, or null when it is not kept. */
	text(revision: string): Promise<string | null>;
	prune(): Promise<void>;
	clear(): Promise<void>;
}

/** Say what became of a change by looking at the note, when nothing was recorded. */
export async function settle(
	intent: Pick<ChangeIntent, 'path' | 'to' | 'before' | 'after'>,
	revisionAt: (path: string) => Promise<string | null>,
): Promise<ChangeOutcome> {
	const here = await revisionAt(intent.path);
	if (intent.to === null) {
		return here === intent.after ? 'applied' : here === intent.before ? 'failed' : 'unknown';
	}
	const there = await revisionAt(intent.to);
	if (here === null && there === intent.after) {
		return 'applied';
	}
	return here === intent.before && there === null ? 'failed' : 'unknown';
}

/** A change as `GET /v1/audit` reports it: one entry, carrying the sequence of its result. */
export function journalEntryOf(record: ChangeRecord): JournalEntry {
	const applied = record.outcome === 'applied';
	return Object.freeze({
		sequence: record.sequence,
		at: record.at,
		operation:
			record.outcome === 'unknown'
				? 'write_unknown'
				: !applied
					? 'write_rejected'
					: record.undoes === null
						? 'write_applied'
						: 'undo_applied',
		actor: record.actor,
		path: record.path,
		result: applied ? 'accepted' : 'refused',
		code: record.outcome === 'conflict' ? 'REVISION_CONFLICT' : record.outcome === 'failed' ? 'INTERNAL_ERROR' : null,
		detail: Object.freeze({
			change_id: record.change,
			operation: record.operation,
			request_id: record.requestId,
			idempotency_key: record.key,
			previous_revision: record.before,
			new_revision: record.after,
			...(record.to === null ? {} : { to_path: record.to }),
			...(record.undoes === null ? {} : { undoes: record.undoes }),
		}),
	});
}
