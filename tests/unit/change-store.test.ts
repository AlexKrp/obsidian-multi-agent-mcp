import { appendFileSync, chmodSync, existsSync, readdirSync, readFileSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import type { VaultWriter } from '../../src/core/vault/ports.js';
import { revisionOf } from '../../src/core/vault/revision.js';
import { historyFolder, RETENTION } from '../../src/integrations/change-store.js';
import { createMockApp } from '../mocks/obsidian.js';
import { caller, copyOf, openChanges, type Changes } from '../support/changes-harness.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const BEFORE = '# Alpha\none\n';
const AFTER = '# Alpha\none\ntwo\n';
const ALPHA = { path: 'Alpha.md', content: BEFORE };

async function append(changes: Changes, content: string, key: string): Promise<string> {
	const plan = await changes.service.plan(
		{
			path: 'Alpha.md',
			expectedRevision: revisionOf(changes.text('Alpha.md') ?? ''),
			operation: { type: 'append_to_section', content },
		},
		caller(),
	);
	return (await changes.service.apply(plan.change, key, caller())).record.change;
}

const linesOf = (root: string, file = 'journal-000001.jsonl') =>
	readFileSync(join(root, file), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);

describe('what is stored', () => {
	it('writes the intent before the note changes, then the result, for the owner only', async () => {
		let atEdit: Record<string, unknown>[] = [];
		const changes = await openChanges({
			files: [ALPHA],
			wrapWriter: (writer) => ({
				...writer,
				edit: (path, change) => {
					atEdit = linesOf(changes.root);
					return writer.edit(path, change);
				},
			}),
		});
		const change = await append(changes, 'two', 'k1');

		expect(atEdit).toHaveLength(1);
		const [intent, result] = linesOf(changes.root);
		expect(intent).toMatchObject({
			v: 1, kind: 'intent', change, operation: 'append_to_section', path: 'Alpha.md',
			before: revisionOf(BEFORE), after: revisionOf(AFTER), key: 'k1', request_id: 'req_1', undoes: null,
			actor: { actor_id: 'sess_1', parent_id: 'cred_1', client_id: null },
		});
		expect(result).toMatchObject({ v: 1, kind: 'result', change, outcome: 'applied' });
		const text = join(changes.root, 'content', revisionOf(BEFORE).slice('sha256:'.length));
		expect(readFileSync(text, 'utf8')).toBe(BEFORE);
		for (const path of [text, join(changes.root, 'journal-000001.jsonl'), join(changes.root, 'vault.json')]) {
			expect(statSync(path).mode & 0o777).toBe(0o600);
		}
		expect(statSync(changes.root).mode & 0o777).toBe(0o700);
	});

	it('keeps each vault apart, outside the vault', () => {
		const [one, two] = [historyFolder('/v/one', 'darwin', {}), historyFolder('/v/two', 'darwin', {})];
		expect(one).toMatch(/Library\/Application Support\/agentic-obsidian-api\/[0-9a-f]{32}$/);
		expect(two).not.toBe(one);
	});
});

describe('a crash', () => {
	/** Copies of the folder and the note at every step of one change. */
	async function steps() {
		const seen: { readonly step: string; readonly root: string; readonly note: string }[] = [];
		const changes = await openChanges({
			files: [ALPHA],
			wrapWriter: (writer): VaultWriter => ({
				...writer,
				edit: async (path, change) => {
					seen.push({ step: 'intent stored', root: copyOf(changes.root), note: changes.text(path) ?? '' });
					await writer.edit(path, change);
					seen.push({ step: 'note changed', root: copyOf(changes.root), note: changes.text(path) ?? '' });
				},
			}),
		});
		const change = await append(changes, 'two', 'k1');
		seen.push({ step: 'result stored', root: copyOf(changes.root), note: AFTER });
		return { change, seen };
	}

	it('after any step leaves a history that says what really happened', async () => {
		const { change, seen } = await steps();
		const outcomes: Record<string, string | undefined> = {};
		for (const { step, root, note } of seen) {
			const mock = createMockApp({ files: [{ path: 'Alpha.md', content: note }] });
			const restarted = await openChanges({ mock, root });
			expect(restarted.service.problem()).toBeNull();
			const [record] = restarted.history.changes();
			outcomes[step] = record?.outcome;

			if (record?.outcome === 'applied') {
				// The reply was lost: the same key gets the first answer, and the note is not changed again.
				const again = await restarted.service.apply(change, 'k1', caller());
				expect(again).toMatchObject({ replayed: true, record: { change } });
				expect(restarted.text('Alpha.md')).toBe(AFTER);
				await restarted.service.undo(change, 'k2', caller());
			}
			expect(restarted.text('Alpha.md')).toBe(BEFORE);
		}
		expect(outcomes).toEqual({ 'intent stored': 'failed', 'note changed': 'applied', 'result stored': 'applied' });
	});

	it('before the intent leaves only an unused text, which the next start removes', async () => {
		const { seen } = await steps();
		const root = seen[0]?.root ?? '';
		truncateSync(join(root, 'journal-000001.jsonl'), 0);
		const restarted = await openChanges({ files: [ALPHA], root });
		expect(restarted.history.changes()).toEqual([]);
		expect(readdirSync(join(root, 'content'))).toEqual([]);
	});

	it('halfway through a line drops that line, wherever it was cut', async () => {
		const { seen } = await steps();
		const root = seen[2]?.root ?? '';
		const whole = readFileSync(join(root, 'journal-000001.jsonl'));
		const firstLine = whole.indexOf('\n') + 1;
		for (const [cut, note] of [
			[1, BEFORE], [firstLine - 1, BEFORE], [firstLine, AFTER], [firstLine + 9, AFTER], [whole.length - 1, AFTER],
		] as const) {
			const copy = copyOf(root);
			truncateSync(join(copy, 'journal-000001.jsonl'), cut);
			const restarted = await openChanges({ files: [{ path: 'Alpha.md', content: note }], root: copy });
			expect(restarted.service.problem()).toBeNull();
			expect(restarted.history.changes().map(({ outcome }) => outcome)).toEqual(cut < firstLine ? [] : ['applied']);
			await append(restarted, 'more', 'k9');
			expect(linesOf(copy).at(-1)).toMatchObject({ kind: 'result', outcome: 'applied' });
		}
	});

	it('on a note edited since is reported as unknown, and never applied again', async () => {
		const { change, seen } = await steps();
		const restarted = await openChanges({ files: [{ path: 'Alpha.md', content: 'by hand' }], root: seen[1]?.root ?? '' });
		expect(restarted.history.changes()[0]?.outcome).toBe('unknown');
		await expect(restarted.service.apply(change, 'k1', caller())).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
		expect(restarted.text('Alpha.md')).toBe('by hand');
		expect(restarted.journal.query({ limit: 5 }).entries[0]?.operation).toBe('write_unknown');
	});
});

describe('a history that cannot be used', () => {
	it.each([
		['a broken line in the middle', 'not json\n', /cannot be read/],
		['a newer format', '{"v":2,"seq":1,"at":1,"kind":"intent","change":"c"}\n', /newer version/],
	])('stops all changes for %s, until it is cleared', async (_name, line, reason) => {
		const first = await openChanges({ files: [ALPHA] });
		await append(first, 'two', 'k1');
		const path = join(first.root, 'journal-000001.jsonl');
		const damaged = line + readFileSync(path, 'utf8');
		writeFileSync(path, damaged);
		const vaultFile = readFileSync(join(first.root, 'vault.json'), 'utf8');

		const broken = await openChanges({ mock: first.mock, root: first.root });
		expect(broken.service.problem()).toMatch(reason);
		await expect(append(broken, 'three', 'k2')).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
		broken.journal.takeSequence();
		expect(readFileSync(path, 'utf8')).toBe(damaged);
		expect(readFileSync(join(first.root, 'vault.json'), 'utf8')).toBe(vaultFile);

		await broken.service.clearHistory();
		expect(broken.service.problem()).toBeNull();
		await append(broken, 'three', 'k2');
	});

	it('refuses the change and leaves the note alone when the intent cannot be stored', async () => {
		const changes = await openChanges({ files: [ALPHA] });
		const edit = vi.spyOn(changes.mock.vault, 'process');
		chmodSync(join(changes.root, 'content'), 0o500);
		try {
			await expect(append(changes, 'two', 'k1')).rejects.toMatchObject({ code: 'JOURNAL_UNAVAILABLE' });
		} finally {
			chmodSync(join(changes.root, 'content'), 0o700);
		}
		expect(edit.mock.calls.length).toBeLessThanOrEqual(1); // the harness's own look at the text
		expect(changes.text('Alpha.md')).toBe(BEFORE);
		await append(changes, 'two', 'k1');
	});
});

describe('sequence numbers', () => {
	it('never go back, over restarts and a cleared history', async () => {
		const first = await openChanges({ files: [ALPHA] });
		await append(first, 'two', 'k1');
		const last = first.journal.takeSequence();
		const second = await openChanges({ mock: first.mock, root: first.root });
		const next = second.journal.takeSequence();
		expect(next).toBeGreaterThan(last);
		await second.service.clearHistory();
		const third = await openChanges({ mock: first.mock, root: first.root });
		expect(third.journal.takeSequence()).toBeGreaterThan(next);
	});

	it('keep changes in the audit after a restart, and say that the rest is gone', async () => {
		const first = await openChanges({ files: [ALPHA] });
		const change = await append(first, 'two', 'k1');
		const second = await openChanges({ mock: first.mock, root: first.root });
		const page = second.journal.query({ limit: 10 });
		expect(page.truncated).toBe(true);
		expect(page.entries).toMatchObject([{ operation: 'write_applied', path: 'Alpha.md', detail: { change_id: change } }]);
	});
});

describe('retention', () => {
	it('removes whole files past 90 days, with their texts', async () => {
		const clock = { now: 1_700_000_000_000 };
		const changes = await openChanges({ files: [ALPHA], clock });
		await append(changes, 'two', 'k1');
		clock.now += 8 * DAY_MS;
		const kept = await append(changes, 'three', 'k2');
		expect(existsSync(join(changes.root, 'journal-000002.jsonl'))).toBe(true);

		clock.now += 83 * DAY_MS;
		await changes.service.prune();
		expect(changes.history.changes().map(({ change }) => change)).toEqual([kept]);
		expect(readdirSync(join(changes.root, 'content'))).toEqual([revisionOf(AFTER).slice('sha256:'.length)]);
		expect(existsSync(join(changes.root, 'journal-000001.jsonl'))).toBe(false);
	});

	it('removes the oldest files first when the size is reached', async () => {
		const changes = await openChanges({ files: [ALPHA], limits: { ...RETENTION, fileBytes: 1, maxBytes: 2_000 } });
		for (const key of ['1', '2', '3', '4', '5', '6']) {
			await append(changes, 'line', key);
		}
		const kept = changes.history.changes().map(({ key }) => key);
		expect(kept.length).toBeLessThan(6);
		expect(kept.at(-1)).toBe('6');
		expect(kept).toEqual(['1', '2', '3', '4', '5', '6'].slice(-kept.length));
	});

	it('clears everything it wrote, and nothing else in the folder', async () => {
		const changes = await openChanges({ files: [ALPHA] });
		const change = await append(changes, 'two', 'k1');
		appendFileSync(join(changes.root, 'content', 'mine.txt'), 'x');
		await changes.service.clearHistory();
		expect(readdirSync(changes.root).sort()).toEqual(['content', 'vault.json']);
		expect(readdirSync(join(changes.root, 'content'))).toEqual(['mine.txt']);
		await expect(changes.service.undo(change, 'k2', caller())).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
		expect(changes.text('Alpha.md')).toBe(AFTER);
	});
});
