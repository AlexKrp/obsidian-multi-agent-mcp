/** What Dataview's objects become as JSON, and what its error texts become. The shapes and texts are those seen in 0.5.68. */

import type { App } from 'obsidian';
import { describe, expect, it } from 'vitest';

import { createDataviewPort } from '../../src/integrations/obsidian-dataview.js';
import { createMockApp } from '../mocks/obsidian.js';
import { dv, fakeDataview, withPlugins } from '../support/plugins.js';

type Given = Parameters<typeof fakeDataview>[1];

const portOf = (plugin: object) => createDataviewPort(withPlugins(createMockApp({ files: [] }), { dataview: plugin }) as unknown as App);
const run = async (answer: Given, limit = 10) => portOf(fakeDataview([], answer).plugin).run('any', limit);
const table = (values: readonly unknown[], headers: readonly string[], type = 'path'): Given => ({ value: { type: 'table', headers, values, idMeaning: { type } } });

const parseError = (shown: string): string => `Error: \n-- PARSING FAILED --------------------------------------------------\n\n${shown}\n\nExpected one of the following: \n\nwhitespace`;

describe('a value from Dataview', () => {
	it.each([
		['text', 'a', 'a'],
		['a number', 1.5, 1.5],
		['no number', Number.NaN, null],
		['yes or no', false, false],
		['nothing', undefined, null],
		['a date', dv.date('2026-12-28'), '2026-12-28'],
		['a time', dv.date('2026-12-28', '09:30'), '2026-12-28T09:30:00.000+01:00'],
		['a duration', dv.duration('PT1H30M'), 'PT1H30M'],
		['a link', dv.link('A/B.md'), 'A/B.md'],
		['a link to a heading', dv.link('A/B.md', 'Tasks'), 'A/B.md#Tasks'],
		['a link to a block', dv.link('A/B.md', 'x1', 'block'), 'A/B.md#^x1'],
		['a web link', { $widget: 'dataview:external-link', url: 'https://example.com', display: 'x' }, 'https://example.com'],
		['a page element', { nodeType: 1, textContent: 'x' }, null],
		['a function', () => 1, null],
		['a list', [dv.link('A.md'), [dv.date('2026-01-01')]], ['A.md', ['2026-01-01']]],
		['an object', { when: dv.date('2026-01-01'), path: 'mine' }, { when: '2026-01-01', path: 'mine' }],
		['a task, without the fields of its note', dv.task('A.md', 'Call\nmore'), '- [ ] Call\nmore'],
		['a list item', { symbol: '1.', text: 'Milk', task: false, children: [] }, '1. Milk'],
	])('%s', async (_, value, wanted) => {
		expect(await run(table([[dv.link('N.md'), value]], ['File', 'v']))).toEqual({ columns: ['note', 'v'], rows: [['N.md', wanted]] });
	});
});

describe('an answer from Dataview', () => {
	it('names the first column itself, for notes and for groups', async () => {
		expect(await run(table([], ['Datei', 'a']))).toEqual({ columns: ['note', 'a'], rows: [] });
		expect(await run(table([['active', 2]], ['status', 'n'], 'group'))).toEqual({ columns: ['group', 'n'], rows: [['active', 2]] });
	});

	it('is a list with a value only when the query asks for one', async () => {
		const pair = (key: unknown, value: unknown) => ({ $widget: 'dataview:list-pair', key, value });
		const list = (values: readonly unknown[], type: string): Given => ({ value: { type: 'list', values, primaryMeaning: { type } } });
		expect(await run(list([dv.link('A.md')], 'path'))).toEqual({ columns: ['note'], rows: [['A.md']] });
		expect(await run(list([pair(dv.link('A.md'), 3)], 'path'))).toEqual({ columns: ['note', 'value'], rows: [['A.md', 3]] });
		expect(await run(list(['active', null], 'group'))).toEqual({ columns: ['group'], rows: [['active'], [null]] });
	});

	it('writes grouped tasks out in order, with four fields each, and stops at the limit', async () => {
		const values = [
			{ key: 'a', rows: [{ key: 'b', rows: [dv.task('A.md', 'one', { section: dv.link('A.md', 'To do') })] }] },
			{ key: 'c', rows: [dv.task('B.md', 'two', { symbol: '2.', status: 'x', completed: true }), dv.task('B.md', 'three')] },
		];
		expect(await run({ value: { type: 'task', values } }, 2)).toEqual({
			columns: ['note', 'heading', 'task', 'completed'],
			rows: [['A.md', 'To do', '- [ ] one', false], ['B.md', null, '2. [x] two', true]],
		});
	});
});

describe('a task of several lines', () => {
	it('keeps its first line apart, for replace_text, and gives the others as more', async () => {
		const values = [dv.task('A.md', 'Send it to\nthe board [due:: 2026-12-22]\r\ntoday'), dv.task('A.md', 'two')];
		expect(await run({ value: { type: 'task', values } })).toEqual({
			columns: ['note', 'heading', 'task', 'completed', 'more'],
			rows: [
				['A.md', null, '- [ ] Send it to', false, 'the board [due:: 2026-12-22]\ntoday'],
				['A.md', null, '- [ ] two', false, null],
			],
		});
	});

	it('shows where a long one is cut', async () => {
		const values = [dv.task('A.md', `one\n${'x'.repeat(201)}`)];
		expect(await run({ value: { type: 'task', values } })).toMatchObject({ rows: [['A.md', null, '- [ ] one', false, `${'x'.repeat(200)}…`]] });
	});

	it('beyond the limit adds no column', async () => {
		const values = [dv.task('A.md', 'one'), dv.task('A.md', 'two\nmore')];
		expect((await run({ value: { type: 'task', values } }, 1)) as object).toMatchObject({ columns: ['note', 'heading', 'task', 'completed'] });
	});
});

describe('an error from Dataview', () => {
	it.each([
		['> 1 | TABEL status\n    | ^', 1, 1],
		['  1 | LIST\n> 2 | WHERE x ==\n    |        ^', 2, 8],
		['   9 | LIST\n> 10 | WHERE )\n     |       ^', 10, 7],
		['Got the end of the input', null, null],
	])('gives the place: %j', async (shown, line, column) => {
		expect(await run({ error: parseError(shown) })).toEqual({ kind: 'unreadable', line, column });
	});

	it('gives the step in which every row failed', async () => {
		const rows = 'failed with an error; first 2:\n\n- No implementation';
		expect(await run({ error: `Every row during operation 'where' ${rows}` })).toEqual({ kind: 'every_row_failed', step: 'where' });
		expect(await run({ error: `Every row during final data extraction ${rows}` })).toEqual({ kind: 'every_row_failed', step: 'columns' });
	});

	it('is otherwise only a refusal', async () => {
		expect(await run({ error: "Unrecognized query operation 'folder'" })).toMatchObject({ kind: 'refused' });
	});
});

describe('a Dataview that cannot answer', () => {
	it('is not ready, whatever it lacks', async () => {
		const good = fakeDataview([], table([], ['File']));
		const { api } = good.plugin;
		for (const plugin of [{}, { api: {} }, { api: { ...api, query: undefined } }, { api: { ...api, index: { initialized: true, pages: {} } } }]) {
			expect(() => portOf(plugin).behind([])).toThrow(expect.objectContaining({ code: 'INTEGRATION_UNAVAILABLE', retryable: true }));
		}
		for (const type of ['calendar', 'table']) {
			await expect(run({ value: { type, values: [1] } })).rejects.toMatchObject({ code: 'INTEGRATION_UNAVAILABLE' });
		}
	});
});
