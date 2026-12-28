/** Dataview queries over the route: what is refused, what is left out, and how fresh the answer is. */

import type { App } from 'obsidian';
import { describe, expect, it } from 'vitest';

import { NO_DEPENDENCIES } from '../../src/core/dependencies.js';
import { createDataviewPort } from '../../src/integrations/obsidian-dataview.js';
import type { FeatureId } from '../../src/toggles.js';
import { createMockApp } from '../mocks/obsidian.js';
import { dv, fakeDataview, withPlugins } from '../support/plugins.js';
import { appWithMockVault, portsOver, readFailure, readSuccess } from './fixtures.js';

const FILES = ['A.md', 'B.md', 'C.md'].map((path) => ({ path, mtime: 5 }));
const TASKS = { value: { type: 'task', values: ['one', 'two', 'three'].map((text, at) => dv.task(FILES[at]?.path ?? '', text)) } };

interface Table {
	readonly columns: readonly string[];
	readonly rows: readonly (readonly unknown[])[];
}

function setUp(options: { answer?: Parameters<typeof fakeDataview>[1]; features?: readonly FeatureId[]; installed?: boolean; onYield?: (turn: number) => void } = {}) {
	const mock = createMockApp({ files: FILES });
	const fake = fakeDataview(FILES, options.answer ?? TASKS);
	withPlugins(mock, { dataview: fake.plugin });
	let [now, turns] = [1_000, 0];
	const { app } = appWithMockVault({}, {
		vault: portsOver(mock),
		dataview: createDataviewPort(mock as unknown as App),
		environment: { now: () => now, newRequestId: () => 'req' },
		yieldToEventLoop: async () => {
			now += 10;
			turns += 1;
			options.onYield?.(turns);
		},
		features: {
			enabled: () => options.features ?? ['dataview'],
			dependencies: () => ({ ...NO_DEPENDENCIES, dataview: options.installed ?? true }),
		},
	});
	const query = async (text: string, more: object = {}): Promise<Response> =>
		app.request('/v1/search/dataview', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: text, ...more }) });
	return { ...fake, query, turns: () => turns };
}

describe('POST /v1/search/dataview', () => {
	it('answers with rows, and says where they come from', async () => {
		const { query, asked } = setUp();
		const { data, meta } = await readSuccess<Table>(await query('TASK FROM #work'));
		expect(data).toEqual({
			columns: ['note', 'heading', 'task', 'completed'],
			rows: [['A.md', null, '- [ ] one', false], ['B.md', null, '- [ ] two', false], ['C.md', null, '- [ ] three', false]],
		});
		expect(meta).toMatchObject({
			truncated: false, omitted: [], warnings: [], budget: { returned_items: 3 },
			search: { used_mode: 'dataview', provider: 'dataview', index_revision: '7' },
			index: { notes: 3, behind: 0 },
		});
		expect(asked).toEqual(['TASK FROM #work\nLIMIT 51']);
	});

	it('says that there is more, and which row comes next', async () => {
		const { data, meta } = await readSuccess<Table>(await setUp().query('TASK FROM #work', { max_results: 2 }));
		expect(data.rows).toHaveLength(2);
		expect(meta).toMatchObject({ truncated: true, omitted: [{ path: 'C.md', reason: 'max_items' }] });
		const all = await readSuccess<Table>(await setUp().query('TASK FROM #work', { max_results: 3 }));
		expect(all.meta.truncated).toBe(false);
	});

	it('stops at the first row that does not fit, so that the order stays right', async () => {
		const values = [['A.md', 'x'], ['p'.repeat(3_000), 'y'], ['C.md', 'z']];
		const { query } = setUp({ answer: { value: { type: 'table', headers: ['File', 'v'], idMeaning: { type: 'group' }, values } } });
		const { data, meta } = await readSuccess<Table>(await query('TABLE v FROM #a GROUP BY b', { max_response_bytes: 1_000 }));
		expect(data).toEqual({ columns: ['group', 'v'], rows: [['A.md', 'x']] });
		expect(meta).toMatchObject({ truncated: true, omitted: [{ path: 'p'.repeat(300), reason: 'max_bytes' }] });
	});

	it.each([
		['csv(', 'TABLE a FROM csv("https://example.com/x.csv")'],
		['csv(', 'TABLE a FROM #x or csv("x.csv")'],
		['csv(', 'TASK FROM #x WHERE text = "csv("'],
		['TABLE, LIST, or TASK', 'CALENDAR file.day FROM #x'],
		['TABLE, LIST, or TASK', 'TABEL a FROM #x'],
		['regextest', 'LIST FROM #x WHERE regextest("^(a+)+$", text)'],
		['Split', 'LIST Split (a, "b") FROM #x'],
		['FROM', 'TASK WHERE !completed'],
		['FROM', 'TASK\n// FROM #x\nWHERE !completed'],
		['FROM', 'LIST WHERE a = "FROM #x"'],
		['FROM', 'TABLE a AS from\nWHERE file.from - 1'],
	])('refuses a query and names %s: %s', async (named, text) => {
		const { query, asked } = setUp();
		const { error } = await readFailure(await query(text), 400, 'INVALID_ARGUMENT');
		expect(error.message).toContain(named);
		expect(error).toMatchObject({ retryable: false, recovery: { parameters: { field: 'query' } } });
		expect(asked).toEqual([]);
	});

	it.each([
		'// what is due\ntask from "A b" where due',
		'TABLE regextest, "split(x)" AS from FROM (#a or -"B") and [[C]]',
		'LIST FROM\n  outgoing([[A]])',
	])('sends the rest on as it is: %j', async (text) => {
		const { query, asked } = setUp();
		await readSuccess(await query(text));
		expect(asked).toEqual([`${text}\nLIMIT 51`]);
	});

	it('says what is wrong with a query, never in the words of Dataview or of a note', async () => {
		const parse = (shown: string) => `Error: \n-- PARSING FAILED ---\n\n${shown}\n\nExpected one of the following: \n\nSECRET`;
		for (const [error, wanted] of [
			[parse('> 1 | LIST FROM #a WHERE )\n    |                    ^'), 'line 1, column 20'],
			[parse('  1 | LIST FROM #a WHERE\n> 2 | LIMIT 51\n    | ^'), 'not finished'],
			[parse('Got the end of the input'), 'not finished'],
			["Every row during operation 'where' failed with an error; first 1:\n\n- SECRET", 'in this step: where'],
			["Unrecognized query operation 'SECRET'", 'FROM comes once'],
		] as const) {
			const refused = await readFailure(await setUp({ answer: { error } }).query('LIST FROM #a WHERE )'), 400, 'INVALID_ARGUMENT');
			expect(refused.error.message).toContain(wanted);
			expect(JSON.stringify(refused)).not.toMatch(/SECRET|PARSING/);
		}
	});

	it('says what is missing', async () => {
		await readFailure(await setUp({ features: [] }).query('LIST FROM #a'), 503, 'FEATURE_DISABLED');
		await readFailure(await setUp({ installed: false }).query('LIST FROM #a'), 503, 'INTEGRATION_UNAVAILABLE');
	});
});

describe("Dataview's first pass over the vault", () => {
	it('is waited for while notes keep coming, and refused as something to retry', async () => {
		const { query, index, read, asked } = setUp();
		index.initialized = false;
		index.pages.clear();
		for (const path of ['A.md', 'B.md']) {
			const { error } = await readFailure(await query('LIST FROM #a'), 503, 'INTEGRATION_UNAVAILABLE');
			expect(error).toMatchObject({ retryable: true, message: expect.stringContaining('of 3 notes are left') as string });
			read(path, 5);
		}
		expect(asked).toEqual([]);
	});

	it('is not needed once every note is there, because one failed read leaves it unfinished for good', async () => {
		const { query, index } = setUp();
		index.initialized = false;
		expect((await readSuccess<Table>(await query('TASK FROM #a'))).meta).toMatchObject({ warnings: [], index: { behind: 0 } });
	});

	it('does not block for ever on a note that Dataview never reads', async () => {
		const { query, index } = setUp();
		index.initialized = false;
		index.pages.delete('B.md');
		await readFailure(await query('TASK FROM #a'), 503, 'INTEGRATION_UNAVAILABLE');
		const { data, meta } = await readSuccess<Table>(await query('TASK FROM #a'));
		expect(data.rows).toHaveLength(3);
		expect(meta).toMatchObject({ warnings: [expect.stringContaining('1 of 3 notes')], index: { behind: 1 } });
	});
});

describe('a query right after a change', () => {
	it('waits until Dataview has read the note', async () => {
		const set = setUp({ onYield: (turn) => (turn === 3 ? set.read('B.md', 5) : undefined) });
		set.read('B.md', 4);
		const { meta } = await readSuccess<Table>(await set.query('TASK FROM #a'));
		expect(set.turns()).toBe(3);
		expect(meta).toMatchObject({ warnings: [], index: { notes: 3, behind: 0 } });
	});

	it('answers after a moment all the same, says so, and does not wait for that change again', async () => {
		const { read, query, turns } = setUp();
		read('B.md', 4);
		const { meta } = await readSuccess<Table>(await query('TASK FROM #a'));
		expect(turns()).toBe(22);
		expect(meta).toMatchObject({ warnings: [expect.stringContaining('1 of 3 notes')], index: { notes: 3, behind: 1 } });
		const again = await readSuccess<Table>(await query('TASK FROM #a'));
		expect(turns()).toBe(22);
		expect(again.meta).toMatchObject({ index: { behind: 1 } });
	});
});
