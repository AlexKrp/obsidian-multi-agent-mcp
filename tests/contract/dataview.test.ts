/** Dataview queries over the route: what is refused, what is left out, and how fresh the answer is. */

import type { App } from 'obsidian';
import { describe, expect, it } from 'vitest';

import { NO_DEPENDENCIES } from '../../src/core/dependencies.js';
import { createDataviewPort } from '../../src/integrations/obsidian-dataview.js';
import type { FeatureId } from '../../src/toggles.js';
import { createMockApp } from '../mocks/obsidian.js';
import { dv, fakeDataview, withPlugins } from '../support/plugins.js';
import { appWithMockVault, defaultSearchRuntime, portsOver, readFailure, readSuccess } from './fixtures.js';

const FILES = ['A.md', 'B.md', 'C.md'].map((path) => ({ path, mtime: 5 }));
const TASKS = { value: { type: 'task', values: ['one', 'two', 'three'].map((text, at) => dv.task(FILES[at]?.path ?? '', text)) } };

interface Table {
	readonly columns: readonly string[];
	readonly rows: readonly (readonly unknown[])[];
}

function setUp(options: { answer?: Parameters<typeof fakeDataview>[1]; features?: readonly FeatureId[]; installed?: boolean; onYield?: (turn: number) => void; takesMs?: number; files?: typeof FILES } = {}) {
	const files = options.files ?? FILES;
	const mock = createMockApp({ files });
	const fake = fakeDataview(files, options.answer ?? TASKS);
	withPlugins(mock, { dataview: fake.plugin });
	let [now, turns] = [1_000, 0];
	const { api } = fake.plugin;
	const ask = api.query.bind(api);
	const runs: (readonly [number, number])[] = [];
	api.query = async (...args) => {
		const from = now;
		now += options.takesMs ?? 0;
		runs.push([from, now]);
		return ask(...args);
	};
	const { app } = appWithMockVault({}, {
		vault: portsOver(mock),
		dataview: createDataviewPort(mock as unknown as App),
		environment: { now: () => now, newRequestId: () => 'req' },
		search: {
			...defaultSearchRuntime(),
			pause: async () => {
				now += 10;
				await Promise.resolve();
			},
		},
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
	const pass = (ms: number): void => {
		now += ms;
	};
	return { ...fake, query, pass, ran: () => runs, turns: () => turns };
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
		const { query, index, pass } = setUp();
		index.initialized = false;
		index.pages.delete('B.md');
		await readFailure(await query('TASK FROM #a'), 503, 'INTEGRATION_UNAVAILABLE');
		await readFailure(await query('TASK FROM #a'), 503, 'INTEGRATION_UNAVAILABLE');
		pass(5_000);
		const { data, meta } = await readSuccess<Table>(await query('TASK FROM #a'));
		expect(data.rows).toHaveLength(3);
		expect(meta).toMatchObject({ warnings: [expect.stringContaining('1 of 3 notes')], index: { behind: 1 } });
	});
});

describe('what keeps an agent from going in circles', () => {
	it('never answers one agent early because another has just seen the same notes missing', async () => {
		const { query, index, asked } = setUp();
		index.initialized = false;
		index.pages.clear();
		const answers = await Promise.all(['LIST FROM #a', 'LIST FROM #b', 'LIST FROM #c'].map(async (text) => query(text)));
		for (const answer of answers) {
			const { error } = await readFailure(answer, 503, 'INTEGRATION_UNAVAILABLE');
			expect(error.recovery).toEqual({ action: 'retry_after_delay', parameters: { retry_after_ms: 2_000 } });
		}
		expect(asked).toEqual([]);
	});

	it('does not wait for more notes than it can, which would only slow Dataview down', async () => {
		const files = Array.from({ length: 51 }, (_, at) => ({ path: `N${String(at)}.md`, mtime: 5 }));
		const { query, index, turns } = setUp({ files });
		index.pages.clear();
		expect((await readSuccess<Table>(await query('LIST FROM #a'))).meta).toMatchObject({ index: { behind: 51 } });
		index.initialized = false;
		await readFailure(await query('LIST FROM #a'), 503, 'INTEGRATION_UNAVAILABLE');
		expect(turns()).toBe(0);
	});

	it('runs one query at a time, and leaves Obsidian as long a rest as each one took', async () => {
		const { query, ran } = setUp({ takesMs: 400 });
		await Promise.all(['a', 'b', 'c'].map(async (tag) => readSuccess(await query(`LIST FROM #${tag}`))));
		const rests = ran().slice(1).map(([from], at) => from - (ran()[at]?.[1] ?? 0));
		expect(rests).toHaveLength(2);
		for (const rest of rests) {
			expect(rest).toBeGreaterThanOrEqual(400);
			expect(rest).toBeLessThan(800);
		}
	});

	it('rests after a query that failed too, and never longer than five seconds', async () => {
		const { query, ran } = setUp({ takesMs: 3_600_000, answer: { error: "Unrecognized query operation 'x'" } });
		await readFailure(await query('LIST FROM #a'), 400, 'INVALID_ARGUMENT');
		await readFailure(await query('LIST FROM #a'), 400, 'INVALID_ARGUMENT');
		const [first, second] = ran();
		expect((second?.[0] ?? 0) - (first?.[1] ?? 0)).toBe(5_000);
	});

	it('refuses a query whose turn does not come within ten seconds, and serves the next', async () => {
		const { query } = setUp({ takesMs: 4_000 });
		const answers = await Promise.all(['a', 'b', 'c', 'd'].map(async (tag) => query(`LIST FROM #${tag}`)));
		const codes = answers.map(({ status }) => status);
		expect(codes).toContain(429);
		expect(codes.filter((code) => code === 200).length).toBeGreaterThan(1);
		await readSuccess(await query('LIST FROM #a'));
	});

	it.each([
		[1_000, 'Raise max_response_bytes, or ask'],
		[49_000, 'No limit is large enough. Ask'],
	])('says what to do when not even one row fits: %i', async (limit, advice) => {
		const values = [['A.md', 'x'.repeat(limit === 1_000 ? 3_000 : 60_000)]];
		const { query } = setUp({ answer: { value: { type: 'table', headers: ['File', 'v'], idMeaning: { type: 'path' }, values } } });
		const { data, meta } = await readSuccess<Table>(await query('TABLE v FROM #a', { max_response_bytes: limit }));
		expect(data.rows).toEqual([]);
		expect(meta).toMatchObject({ truncated: true, warnings: [expect.stringContaining(advice)] });
	});

	it('names what is not in the vault only when there are no rows', async () => {
		const { query } = setUp({ answer: { value: { type: 'task', values: [] } } });
		const warned = async (text: string) => (await readSuccess<Table>(await query(text))).meta['warnings'];
		expect(await warned('TASK FROM "Nowhere" OR "A" OR "B.md" OR "" WHERE text = "from x"')).toEqual([expect.stringMatching(/^No note is named "Nowhere" or/)]);
		expect(await warned('TASK FROM #a')).toEqual([]);
		expect((await readSuccess<Table>(await setUp().query('TASK FROM "Nowhere"'))).meta['warnings']).toEqual([]);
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
