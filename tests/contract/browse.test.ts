/** Looking around a vault: folders, labels, the daily note, open tabs, and long notes in parts. */

import moment from 'moment';
import type { App } from 'obsidian';
import { describe, expect, it } from 'vitest';

import { NO_DEPENDENCIES } from '../../src/core/dependencies.js';
import { createObsidianAppPort } from '../../src/integrations/obsidian-app.js';
import type { FeatureId } from '../../src/toggles.js';
import { createMockApp, type MockFileFixture } from '../mocks/obsidian.js';
import { appWithMockVault, portsOver, readFailure, readSuccess } from './fixtures.js';

const FILES: readonly MockFileFixture[] = [
	{ path: 'Zed.md', content: 'z', tags: ['#project', '#project'], properties: { status: 'draft' } },
	{ path: 'Plan.pdf', content: 'pdf' },
	{ path: 'Projects/Alpha.md', content: 'a', tags: ['#project', '#Project/web'], properties: { status: 'done', owner: 'Kim' } },
	{ path: 'Projects/Deep/Beta.md', content: 'b' },
	{ path: 'Projects 2/Gamma.md', content: 'c' },
];

function setUp(options: { files?: readonly MockFileFixture[]; features?: readonly FeatureId[]; daily?: object } = {}) {
	const mock = createMockApp({ files: options.files ?? FILES });
	const plugins = { 'daily-notes': options.daily ?? { enabled: false } };
	const { app } = appWithMockVault({}, {
		vault: portsOver(mock),
		obsidian: createObsidianAppPort({ ...mock, internalPlugins: { plugins } } as unknown as App, (date, pattern) => {
			const day = date === null ? moment('2026-12-24') : moment(date, 'YYYY-MM-DD', true);
			return day.isValid() ? day.format(pattern) : null;
		}),
		features: { enabled: () => options.features ?? ['workspace'], dependencies: () => NO_DEPENDENCIES },
	});
	const get = async (path: string): Promise<Response> => app.request(path);
	const open = async (path: string): Promise<Response> =>
		app.request('/v1/workspace/open', {
			method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path }),
		});
	return { mock, get, open };
}

interface Folder {
	readonly path: string;
	readonly entries: readonly { readonly kind: string; readonly path: string; readonly notes?: number; readonly size?: number }[];
}

describe('GET /v1/folder', () => {
	it('lists the top of the vault: folders with their notes, then every file', async () => {
		const { data } = await readSuccess<Folder>(await setUp().get('/v1/folder'));
		expect(data.entries.map(({ path, notes, size }) => [path, notes ?? `${String(size)} bytes`])).toEqual([
			['Projects', 2], ['Projects 2', 1], ['Plan.pdf', '3 bytes'], ['Zed.md', '1 bytes'],
		]);
	});

	it.each(['Projects', 'Projects/'])('lists only what is directly inside %s', async (path) => {
		const { data } = await readSuccess<Folder>(await setUp().get(`/v1/folder?path=${encodeURIComponent(path)}`));
		expect(data).toMatchObject({ path: 'Projects', entries: [{ path: 'Projects/Deep', notes: 1 }, { path: 'Projects/Alpha.md' }] });
	});

	it('pages, and refuses a cursor from another folder', async () => {
		const { get } = setUp();
		const seen: string[] = [];
		let cursor = '';
		do {
			const page = await readSuccess<Folder>(await get(`/v1/folder?max_results=3${cursor}`));
			seen.push(...page.data.entries.map(({ path }) => path));
			const next = (page.meta as { next_cursor?: string }).next_cursor;
			cursor = next === undefined ? '' : `&cursor=${next}`;
			if (cursor !== '') {
				expect(page.meta).toMatchObject({ truncated: true });
				await readFailure(await get(`/v1/folder?path=Projects${cursor}`), 400, 'INVALID_ARGUMENT');
			}
		} while (cursor !== '');
		expect(seen).toEqual(['Projects', 'Projects 2', 'Plan.pdf', 'Zed.md']);
	});

	it('refuses a folder that is not there, a file, and a hidden one', async () => {
		const { get } = setUp();
		const missing = await readFailure(await get('/v1/folder?path=Projects%2FNope'), 404, 'NOTE_NOT_FOUND');
		expect(missing.error.recovery).toMatchObject({ tool: 'list_folder', parameters: { path: 'Projects' } });
		await readFailure(await get('/v1/folder?path=Zed.md'), 404, 'NOTE_NOT_FOUND');
		await readFailure(await get('/v1/folder?path=.obsidian'), 400, 'INVALID_PATH');
	});
});

describe('labels', () => {
	const labels = async (path: string, options?: Parameters<typeof setUp>[0]) => {
		const { mock, get } = setUp(options);
		const { data, meta } = await readSuccess<{ results: unknown }>(await get(path));
		expect(mock.reads.total).toBe(0);
		return { results: data.results, meta };
	};

	it('counts notes, not uses, and keeps spellings and nested tags apart', async () => {
		expect((await labels('/v1/tags')).results).toEqual([{ name: '#project', notes: 2 }, { name: '#Project/web', notes: 1 }]);
		expect((await labels('/v1/properties')).results).toEqual([{ name: 'status', notes: 2 }, { name: 'owner', notes: 1 }]);
	});

	it('says when a note is not indexed yet', async () => {
		const { meta } = await labels('/v1/tags', { files: [{ path: 'New.md', content: '#a', cached: false }] });
		expect(meta.warnings).toEqual([expect.stringContaining('1 note(s) are not indexed')]);
	});
});

describe('GET /v1/daily-note', () => {
	const daily = { enabled: true, instance: { options: { folder: 'Journal/', format: 'YYYY/MM/YYYY-MM-DD', template: 'Templates/Day' } } };

	it('follows the settings of the core plugin', async () => {
		const { get } = setUp({ daily, files: [{ path: 'Journal/2026/12/2026-12-24.md', content: 'x' }] });
		expect((await readSuccess(await get('/v1/daily-note'))).data).toEqual({
			date: '2026-12-24', path: 'Journal/2026/12/2026-12-24.md', exists: true, template_path: 'Templates/Day.md',
		});
		expect((await readSuccess(await get('/v1/daily-note?date=2027-01-02'))).data).toMatchObject({
			path: 'Journal/2027/01/2027-01-02.md', exists: false,
		});
	});

	it('works when nothing is set, as in a new vault', async () => {
		const { get } = setUp({ daily: { enabled: true, instance: {} } });
		expect((await readSuccess(await get('/v1/daily-note'))).data).toMatchObject({ path: '2026-12-24.md', template_path: null });
	});

	it('refuses a day that does not exist, and says when the plugin is off', async () => {
		await readFailure(await setUp({ daily }).get('/v1/daily-note?date=2026-02-30'), 400, 'INVALID_ARGUMENT');
		await readFailure(await setUp().get('/v1/daily-note'), 503, 'INTEGRATION_UNAVAILABLE');
	});
});

describe('open notes', () => {
	it('opens a file once, goes back to its tab, and reports what is in front', async () => {
		const { get, open } = setUp();
		const workspace = async () => (await readSuccess(await get('/v1/workspace'))).data;
		expect(await workspace()).toEqual({ active: null, open: [] });
		for (const path of ['Zed.md', 'Projects/Alpha.md', 'Zed.md']) {
			await readSuccess(await open(path));
		}
		expect(await workspace()).toEqual({ active: 'Zed.md', open: ['Zed.md', 'Projects/Alpha.md'] });
		await readFailure(await open('Missing.md'), 404, 'NOTE_NOT_FOUND');
	});

	it('is refused while the feature is off', async () => {
		const { get, open } = setUp({ features: [] });
		await readFailure(await get('/v1/workspace'), 503, 'FEATURE_DISABLED');
		await readFailure(await open('Zed.md'), 503, 'FEATURE_DISABLED');
	});
});

describe('content_from', () => {
	interface Part {
		readonly content?: string;
		readonly content_range?: { readonly from: number; readonly to: number; readonly total: number };
	}
	const read = async (content: string, max: number) => {
		const { get } = setUp({ files: [{ path: 'Long.md', content }] });
		const parts: string[] = [];
		let from = 0;
		for (;;) {
			const { data, meta } = await readSuccess<Part>(await get(`/v1/note?path=Long.md&content_from=${String(from)}&max_response_bytes=${String(max)}`));
			const { to, total } = data.content_range ?? { to: 0, total: 0 };
			expect(meta).toMatchObject({ truncated: to < total });
			parts.push(data.content ?? '');
			if (to >= total || to === from) {
				return parts;
			}
			from = to;
		}
	};

	it('reads a note over the limit completely, in whole lines', async () => {
		const text = Array.from({ length: 6_000 }, (_, line) => `Line ${String(line)} "quoted" — zażółć 🎄\n`).join('');
		const { get } = setUp({ files: [{ path: 'Long.md', content: text }] });
		const whole = await readSuccess<Part>(await get('/v1/note?path=Long.md'));
		const to = whole.data.content_range?.to ?? 0;
		expect(whole.data).toMatchObject({ content: text.slice(0, to), content_range: { from: 0, to, total: text.length } });
		expect(whole.data.content?.endsWith('\n')).toBe(true);
		expect(whole.meta).toMatchObject({ truncated: true, omitted: [{ path: 'Long.md', relation: 'content', reason: 'max_bytes' }] });
		expect(whole.meta.warnings).toEqual([expect.stringContaining(`content_from=${String(to)}`)]);
		const rest = await readSuccess<Part>(await get(`/v1/note?path=Long.md&content_from=${String(to)}`));
		expect(rest.data.content).toBe(text.slice(to, rest.data.content_range?.to));

		const parts = await read(text, 50_000);
		expect(parts.join('')).toBe(text);
		expect(parts.length).toBeGreaterThan(3);
		expect(parts.every((part) => part.endsWith('\n') && Buffer.byteLength(JSON.stringify(part)) <= 50_000)).toBe(true);
	});

	it('cuts one endless line without splitting a character', async () => {
		const text = `a${'🎄'.repeat(300)}`;
		const parts = await read(text, 101);
		expect(parts.join('')).toBe(text);
		expect(parts.every((part) => Buffer.from(part).toString() === part)).toBe(true);
	});

	it('sends a note that fits as before, and none of a text of which not one character fits', async () => {
		const { get } = setUp({ files: [{ path: 'Long.md', content: '\u{1f384}'.repeat(50) }] });
		expect((await readSuccess<Part>(await get('/v1/note?path=Long.md'))).data).not.toHaveProperty('content_range');
		for (const max of [1, 5, 120]) {
			const { data, meta } = await readSuccess<Part>(await get(`/v1/note?path=Long.md&max_response_bytes=${String(max)}`));
			expect(meta.truncated).toBe(true);
			if (data.content === undefined) {
				expect(data).not.toHaveProperty('content_range');
			} else {
				// Two units to a character, so an odd end would be half of one.
				expect((data.content_range?.to ?? 1) % 2).toBe(0);
			}
		}
	});

	it('reads one section from the offset of its heading, and sends no structure again', async () => {
		const { get } = setUp({ files: [{ path: 'Long.md', content: '# A\none\n## B\ntwo\n' }] });
		const { data } = await readSuccess<Part & { headings: readonly { offset: number }[] }>(await get('/v1/note?path=Long.md'));
		const part = (await readSuccess<Part>(await get(`/v1/note?path=Long.md&content_from=${String(data.headings[1]?.offset)}`))).data;
		expect(part).toMatchObject({ content: '## B\ntwo\n', content_range: { from: 8, to: 17, total: 17 } });
		expect(part).not.toHaveProperty('headings');
	});

	it('reads one section by its heading, in parts when it is long', async () => {
		const long = `### Tasks\n${'- something to do\n'.repeat(20)}`;
		const text = `# Note\n\n## A\n\n### Tasks\n- one\n\n## B\n\n${long}## C\nlast\n`;
		const { get } = setUp({ files: [{ path: 'Long.md', content: text }] });
		const section = async (query: string) => (await readSuccess<Part>(await get(`/v1/note?path=Long.md&${query}`))).data;

		expect(await section('section=A')).toMatchObject({ content: '## A\n\n### Tasks\n- one\n\n' });
		const start = text.indexOf(long);
		const first = await section('section=B%20%3E%20Tasks&max_response_bytes=100');
		expect(first.content_range).toMatchObject({ from: start, total: start + long.length });
		const rest = await section(`section=B%20%3E%20Tasks&content_from=${String(first.content_range?.to)}`);
		expect(`${String(first.content)}${String(rest.content)}`).toBe(long);
	});

	it('names the headings when a section is not there, or there twice', async () => {
		const { get } = setUp({ files: [{ path: 'Long.md', content: '# A\n## Tasks\n# B\n## Tasks\n' }] });
		for (const wanted of ['Task', 'Tasks']) {
			const { error } = await readFailure(await get(`/v1/note?path=Long.md&section=${wanted}`), 400, 'INVALID_ARGUMENT');
			expect(error.recovery).toMatchObject({
				tool: 'read_note',
				parameters: { field: 'section', available_headings: [['A'], ['A', 'Tasks'], ['B'], ['B', 'Tasks']] },
			});
		}
		await readFailure(await get('/v1/note?path=Long.md&section=A&include=metadata'), 400, 'INVALID_ARGUMENT');
		await readFailure(await get('/v1/note?path=Long.md&section=A&content_from=20'), 400, 'INVALID_ARGUMENT');
	});

	it('stops rather than loops when nothing fits', async () => {
		expect(await read('\nabc', 1)).toEqual(['']);
	});

	it('refuses an offset past the end, and a contradiction', async () => {
		const { get } = setUp();
		await readFailure(await get('/v1/note?path=Zed.md&content_from=2'), 400, 'INVALID_ARGUMENT');
		await readFailure(await get('/v1/note?path=Zed.md&content_from=0&include=metadata'), 400, 'INVALID_ARGUMENT');
	});
});
