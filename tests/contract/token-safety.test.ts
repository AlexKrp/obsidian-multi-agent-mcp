/**
 * What an answer may cost an agent, for every tool, over a vault made to be expensive: a long note, one
 * that 900 others link to, and a folder with 900 notes.
 */

import { beforeEach, describe, expect, it } from 'vitest';

import { setUp, type Envelope } from '../support/mcp-harness.js';
import { dv, fakeDataview, withPlugins } from '../support/plugins.js';

const LINE = 'The team wrote this down so that nobody has to ask again, and it is reviewed every spring.\n';
const FILES = [
	{ path: 'Star.md', content: '# Star\n' },
	{ path: 'Long.md', content: `# Long\n\n${LINE.repeat(300)}\n## Tasks\n\n- one\n\n## Rest\n\n${LINE.repeat(50)}` },
	...Array.from({ length: 900 }, (_, index) => ({
		path: `Notes/Working note ${String(index)}.md`,
		content: `# Working note ${String(index)}\n\n[[Star]] ${LINE.repeat(3)}`,
		links: ['Star'],
		tags: [`#topic-${String(index)}`],
	})),
];

const LIMIT = 2_000;
/** The arguments, the most an answer may take by default, and the most with a limit of 2,000 bytes, or null when it takes none. */
const ROWS: Readonly<Record<string, readonly [Record<string, unknown>, number, number | null]>> = {
	open_session: [{}, 1_000, null],
	read_capabilities: [{}, 8_000, null],
	read_note: [{ path: 'Long.md' }, 40_000, 3_000],
	read_note_links: [{ path: 'Star.md', direction: 'in' }, 15_000, 3_000],
	search_text: [{ query: 'team' }, 20_000, 4_000],
	search_metadata: [{}, 10_000, 4_000],
	read_context: [{ path: 'Star.md', purpose: 'test', include: ['content', 'links', 'neighbours'] }, 55_000, 8_000],
	list_folder: [{ path: 'Notes' }, 15_000, 3_000],
	list_tags: [{}, 8_000, 3_000],
	list_properties: [{}, 8_000, 3_000],
	find_daily_note: [{}, 2_000, null],
	read_workspace: [{}, 2_000, null],
	open_note: [{ path: 'Star.md' }, 2_000, null],
	search_semantic: [{ query: 'spring' }, 2_000, 2_000],
	query_dataview: [{ query: 'TASK FROM "Notes"' }, 20_000, 3_000],
	change_note: [{ path: 'New.md', expected_revision: null, operation: { type: 'create_file', content: LINE.repeat(200) } }, 1_000, null],
	plan_changes: [{ path: 'Newer.md', expected_revision: null, operation: { type: 'create_file', content: LINE.repeat(200) } }, 1_000, 1_000],
	apply_changes: [{ change_id: 'chg_none', idempotency_key: 'k' }, 1_000, null],
	undo_changes: [{ change_id: 'chg_none', idempotency_key: 'k' }, 1_000, null],
};

/** Nothing to apply or undo by that id, and no plugin for the other two. A refusal is an answer too. */
const REFUSED = ['find_daily_note', 'search_semantic', 'apply_changes', 'undo_changes'];

describe('what an answer costs', () => {
	let agent: Awaited<ReturnType<Awaited<ReturnType<typeof setUp>>['connect']>>;
	let session: string;
	const bytes = (answer: Envelope): number => Buffer.byteLength(JSON.stringify(answer));

	// For each test, because the history folder is removed after each one.
	beforeEach(async () => {
		const set = await setUp(undefined, ['context', 'changes', 'delete', 'workspace', 'dataview'], 'writer', FILES);
		const { mock } = set.changes;
		const notes = mock.vault.getMarkdownFiles().map(({ path, stat }) => ({ path, mtime: stat.mtime }));
		const values = notes.map(({ path }) => dv.task(path, `${LINE.trim()} [due:: 2026-12-28]\n${LINE.repeat(20)}`));
		withPlugins(mock, { dataview: fakeDataview(notes, { value: { type: 'task', values } }).plugin });
		agent = await set.connect();
		session = await agent.open();
	});

	it('is limited for every tool there is', () => {
		expect(Object.keys(ROWS).sort()).toEqual(agent.tools.map(({ name }) => name).sort());
		for (const { name, inputSchema } of agent.tools) {
			expect('max_response_bytes' in (inputSchema.properties ?? {}), name).toBe(ROWS[name]?.[2] !== null);
		}
	});

	it.each(Object.entries(ROWS))('%s', async (name, [args, most, limited]) => {
		const own = name === 'open_session' ? {} : { session };
		const answer = await agent.call(name, { ...own, ...args });
		expect(answer.ok, JSON.stringify(answer.error)).toBe(!REFUSED.includes(name));
		expect(bytes(answer)).toBeLessThan(most);
		if (limited !== null) {
			expect(bytes(await agent.call(name, { ...own, ...args, max_response_bytes: LIMIT }))).toBeLessThan(limited);
		}
	});

	it('is small for one section, and for a line added to it', async () => {
		const read = await agent.call('read_note', { session, path: 'Long.md', section: 'Tasks' });
		const done = await agent.call('change_note', {
			session, path: 'Long.md', expected_revision: read.data['revision'],
			operation: { type: 'append_to_section', heading: ['Tasks'], content: '- two' },
		});
		expect(done.error).toBeUndefined();
		expect(bytes(read) + bytes(done)).toBeLessThan(2_000);
	});

	it.each(['read_note_links', 'search_text', 'search_metadata', 'list_folder', 'list_tags'])(
		'%s comes to an end, and no page comes twice',
		async (name) => {
			const seen = new Set<string>();
			let cursor: unknown;
			do {
				const page = await agent.call(name, {
					session, ...ROWS[name]?.[0], max_results: 200, ...(cursor === undefined ? {} : { cursor }),
				});
				expect(page.ok).toBe(true);
				cursor = page.meta['next_cursor'];
				expect(seen.has(String(cursor))).toBe(false);
				seen.add(String(cursor));
			} while (cursor !== undefined);
			expect(seen.size).toBeGreaterThan(2);
		},
		// Reads every note several times. It is about the pages, not the time, and a busy computer needs longer.
		20_000,
	);
});
