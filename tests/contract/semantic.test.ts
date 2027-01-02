/** Search by meaning, over an index that belongs to another plugin. */

import type { App } from 'obsidian';
import { describe, expect, it } from 'vitest';

import { NO_DEPENDENCIES } from '../../src/core/dependencies.js';
import { createSmartConnectionsPort } from '../../src/integrations/obsidian-smart-connections.js';
import type { FeatureId } from '../../src/toggles.js';
import { createMockApp } from '../mocks/obsidian.js';
import { fakeSmartConnections, withPlugins } from '../support/plugins.js';
import { appWithMockVault, portsOver, readFailure, readSuccess } from './fixtures.js';

const GARDEN = '# Garden\nintro\n\n## Tomatoes\nWater them daily.\n';

interface Result {
	readonly path: string;
	readonly heading: string | null;
	readonly offset: number;
	readonly snippet?: string;
	readonly stale: boolean;
}

function setUp(options: { features?: readonly FeatureId[]; installed?: boolean } = {}) {
	const mock = createMockApp({
		files: [
			{ path: 'Home/Garden.md', content: GARDEN, mtime: 5 },
			{ path: 'Home/Kitchen.md', content: 'Pans', mtime: 5 },
			{ path: 'Work/Plan.md', content: 'Ship it', mtime: 9 },
			{ path: 'New.md', content: 'not indexed', mtime: 5 },
		],
	});
	const smart = fakeSmartConnections(
		[
			{ path: 'Home/Garden.md', vec: [0.95, 0], mtime: 5, sections: [{ line: 1, vec: [0.2, 0.9] }, { line: 5, vec: [0.9, 0.1] }] },
			{ path: 'Home/Kitchen.md', vec: [0.6, 0], mtime: 5 },
			{ path: 'Work/Plan.md', vec: [0.1, 0.9], mtime: 7 },
			{ path: 'Deleted.md', vec: [1, 1], mtime: 5 },
		],
		{ vegetables: [1, 0] },
	);
	withPlugins(mock, { 'smart-connections': smart });
	const { app } = appWithMockVault({}, {
		vault: portsOver(mock),
		semantic: createSmartConnectionsPort(mock as unknown as App),
		features: {
			enabled: () => options.features ?? ['search'],
			dependencies: () => ({ ...NO_DEPENDENCIES, 'smart-connections': options.installed ?? true }),
		},
	});
	const search = async (body: object): Promise<Response> =>
		app.request('/v1/search/semantic', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
	const results = async (body: object) => (await readSuccess<{ results: readonly Result[] }>(await search(body))).data.results;
	return { smart, search, results };
}

describe('POST /v1/search/semantic', () => {
	it('gives each note once, with its closest section and where to read it', async () => {
		const { search } = setUp();
		const { data, meta } = await readSuccess<{ results: readonly Result[] }>(await search({ query: ' vegetables ' }));
		expect(data.results.map(({ path }) => path)).toEqual(['Home/Garden.md', 'Home/Kitchen.md', 'Work/Plan.md']);
		expect(data.results[0]).toMatchObject({ heading: 'Tomatoes', offset: GARDEN.indexOf('Water'), snippet: 'Water them daily.\n', stale: false });
		expect(data.results[1]).toMatchObject({ heading: null, offset: 0, snippet: 'Pans' });
		expect(meta).toMatchObject({
			search: { used_mode: 'semantic', provider: 'smart-connections' },
			scan: { unindexed: 1 },
			warnings: [expect.stringContaining('1 of 4 notes are not in the index')],
		});
	});

	it('marks a note that changed since it was indexed, and shows no section of it', async () => {
		const plan = (await setUp().results({ query: 'vegetables' })).at(-1);
		expect(plan).toMatchObject({ path: 'Work/Plan.md', stale: true, heading: null, offset: 0 });
		expect(plan).not.toHaveProperty('snippet');
	});

	it('finds related notes, without the note itself', async () => {
		expect((await setUp().results({ related_to: 'Home/Kitchen.md' })).map(({ path }) => path)).toEqual(['Home/Garden.md', 'Work/Plan.md']);
	});

	it('stays in one folder, and stops at max_results', async () => {
		const { results } = setUp();
		expect((await results({ query: 'vegetables', path_prefix: 'Work/' })).map(({ path }) => path)).toEqual(['Work/Plan.md']);
		expect(await results({ query: 'vegetables', max_results: 1 })).toHaveLength(1);
	});

	it('pauses while it goes through a large index, so that Obsidian stays usable', async () => {
		const items = Object.fromEntries(Array.from({ length: 40 }, (_, at) => [String(at), {
			path: `${String(at)}.md`,
			filter: () => true,
			get vec() {
				const until = performance.now() + 2;
				while (performance.now() < until);
				return [1, 0];
			},
		}]));
		const mock = withPlugins(createMockApp({ files: [] }), {
			'smart-connections': { env: { state: 'loaded', smart_sources: { items, embed_model: { embed: async () => ({ vec: [1, 0] }) } } } },
		});
		let pauses = 0;
		const { hits } = await createSmartConnectionsPort(mock as unknown as App).nearest(
			{ query: 'x' },
			{ prefix: '', limit: 10, yieldToEventLoop: async () => void (pauses += 1) },
		);
		expect(hits).toHaveLength(40);
		expect(pauses).toBeGreaterThan(3);
	});

	it('refuses both, neither, an empty query, and a missing note', async () => {
		const { search } = setUp();
		for (const body of [{}, { query: ' ' }, { query: 'x', related_to: 'New.md' }]) {
			await readFailure(await search(body), 400, 'INVALID_ARGUMENT');
		}
		await readFailure(await search({ related_to: 'Missing.md' }), 404, 'NOTE_NOT_FOUND');
	});

	it('says what is missing, and never falls back to words', async () => {
		await readFailure(await setUp({ features: [] }).search({ query: 'vegetables' }), 503, 'FEATURE_DISABLED');
		await readFailure(await setUp({ installed: false }).search({ query: 'vegetables' }), 503, 'INTEGRATION_UNAVAILABLE');
		const { smart, search } = setUp();
		await readFailure(await search({ query: 'the model has no answer' }), 503, 'INTEGRATION_UNAVAILABLE');
		smart.env.state = 'loading';
		const loading = await readFailure(await search({ query: 'vegetables' }), 503, 'INTEGRATION_UNAVAILABLE');
		expect(loading.error).toMatchObject({ retryable: true, recovery: { action: 'retry_later_or_search_text' } });
	});

	it('has the index loaded when Smart Connections holds that back, and only then', async () => {
		const { smart, search } = setUp();
		let loads = 0;
		smart.env.load = async () => {
			loads += 1;
			smart.env.state = 'loaded';
		};
		smart.env.state = 'init';
		await readFailure(await search({ query: 'vegetables' }), 503, 'INTEGRATION_UNAVAILABLE');
		expect(loads).toBe(0);

		smart.env.defer_loading = true;
		await readSuccess(await search({ query: 'vegetables' }));
		await readSuccess(await search({ query: 'vegetables' }));
		expect(loads).toBe(1);

		smart.env.state = 'load_error';
		smart.env.load = async () => Promise.reject(new Error('the index is broken'));
		const { error } = await readFailure(await search({ query: 'vegetables' }), 503, 'INTEGRATION_UNAVAILABLE');
		expect(JSON.stringify(error)).not.toContain('broken');
	});

	it('does not let an agent wait for a note that may never be in the index', async () => {
		const { error } = await readFailure(await setUp().search({ related_to: 'New.md' }), 503, 'INTEGRATION_UNAVAILABLE');
		expect(error).toMatchObject({
			retryable: false,
			recovery: { action: 'search_with_query', parameters: { field: 'related_to' } },
		});
		expect(error.recovery).not.toHaveProperty('tool');
		expect(error.message).toMatch(/Do not wait/);
	});
});
