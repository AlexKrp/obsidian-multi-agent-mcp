/** Looking around a vault: folders, the tags and properties in use, the daily note, and what is open. */

import { ApiError } from '../../errors.js';
import { requireFeature, type GateContext } from '../features/gate.js';
import type { AppPort, CachedStructure, DailyNote, FolderEntry, VaultPorts } from './ports.js';

const BATCH = 200;

function compare(left: string, right: string): number {
	return left === right ? 0 : left < right ? -1 : 1;
}

/** Folders first, then files, each by name. */
export function folderEntries(app: AppPort, path: string): readonly FolderEntry[] {
	const entries = app.listFolder(path);
	if (entries === null) {
		throw new ApiError('NOTE_NOT_FOUND', `The vault holds no folder at ${path}.`, {
			retryable: false,
			recovery: { action: 'list_folder', tool: 'list_folder', parameters: { path: path.split('/').slice(0, -1).join('/') } },
			details: { path },
		});
	}
	return [...entries].sort((a, b) => (a.kind === b.kind ? compare(a.name, b.name) : a.kind === 'folder' ? -1 : 1));
}

export interface LabelCount {
	readonly name: string;
	/** Notes that have it, however often each one does. */
	readonly notes: number;
}

export interface LabelCounts {
	readonly labels: readonly LabelCount[];
	/** Notes Obsidian has not indexed yet, so their labels are not counted. */
	readonly unindexed: number;
	/** The first note not counted, when the deadline came first. */
	readonly stoppedAt: string | null;
}

/** Count a label over every note, from the index and without reading a file. Most used first. */
export async function countLabels(
	vault: VaultPorts,
	labelsOf: (cached: CachedStructure) => readonly string[],
	pace: { readonly outOfTime: () => boolean; readonly yieldToEventLoop: () => Promise<void> },
): Promise<LabelCounts> {
	const counts = new Map<string, number>();
	let unindexed = 0;
	let stoppedAt: string | null = null;
	for (const [index, { path }] of (await vault.files.listMarkdownFiles()).entries()) {
		if (index > 0 && index % BATCH === 0) {
			await pace.yieldToEventLoop();
			if (pace.outOfTime()) {
				stoppedAt = path;
				break;
			}
		}
		const cached = await vault.structure.getStructure(path);
		if (cached === null) {
			unindexed += 1;
			continue;
		}
		for (const name of new Set(labelsOf(cached).map((label) => label.normalize('NFC')))) {
			counts.set(name, (counts.get(name) ?? 0) + 1);
		}
	}
	const labels = [...counts].map(([name, notes]) => ({ name, notes }));
	return { labels: labels.sort((a, b) => b.notes - a.notes || compare(a.name, b.name)), unindexed, stoppedAt };
}

export function dailyNote(app: AppPort, date: string | null): DailyNote {
	const found = app.dailyNote(date);
	if (found === null) {
		throw new ApiError('INTEGRATION_UNAVAILABLE', 'The core plugin "Daily notes" is switched off in Obsidian.', {
			retryable: false,
			recovery: { action: 'ask_user_to_enable_daily_notes' },
			details: { missing_dependencies: ['daily-notes'] },
		});
	}
	if (found === undefined) {
		throw new ApiError('INVALID_ARGUMENT', 'There is no such day. Give the date as YYYY-MM-DD, or leave it out for today.', {
			retryable: false,
			recovery: { action: 'correct_request_parameters', parameters: { field: 'date' } },
		});
	}
	return found;
}

export function openNotes(app: AppPort, gate: GateContext): ReturnType<AppPort['openNotes']> {
	requireFeature('workspace', gate);
	return app.openNotes();
}

export async function showNote(app: AppPort, path: string, gate: GateContext): Promise<boolean> {
	requireFeature('workspace', gate);
	return app.show(path);
}
