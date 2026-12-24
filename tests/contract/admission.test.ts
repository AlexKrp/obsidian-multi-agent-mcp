/**
 * Every note route gives back the in-flight slot it takes.
 *
 * Composed over the **real** runtime. The shared fixture's admission has a no-op `release`, so a
 * route that never released passed every other test while one note read locked its caller out of
 * the vault until the plugin restarted. Found in a real Obsidian, not by the suite.
 */

import { describe, expect, it } from 'vitest';

import { createRuntime } from '../../src/core/runtime.js';
import { appWithMockVault, defaultSearchRuntime } from './fixtures.js';

const ROUTES = [
	'/v1/note',
	'/v1/revision',
	'/v1/note/structure',
	'/v1/note/properties',
	'/v1/note/links',
] as const;

const BROWSE = ['/v1/folder', '/v1/tags', '/v1/properties', '/v1/daily-note', '/v1/workspace'] as const;

function appOverRealRuntime() {
	const runtime = createRuntime();
	let admitted = 0;
	const { app } = appWithMockVault(
		{ files: [{ path: 'Alpha.md', content: '# Alpha' }] },
		{
			search: {
				...defaultSearchRuntime(),
				admit: async ({ deadlineAtMs, ...request }) => {
					const admission = await runtime.admit({
						...request,
						...(deadlineAtMs === null ? {} : { deadlineAtMs }),
					});
					admitted += 1;
					return admission;
				},
			},
		},
	);
	return { app, runtime, admitted: () => admitted };
}

describe.each(ROUTES)('GET %s', (route) => {
	it('releases its slot after serving, so the same caller can read again', async () => {
		const { app, runtime, admitted } = appOverRealRuntime();

		expect((await app.request(`${route}?path=Alpha.md`)).status).toBe(200);
		expect(runtime.inFlightScans()).toBe(0);

		expect((await app.request(`${route}?path=Alpha.md`)).status).toBe(200);
		expect(admitted()).toBe(2);
	});

	it('releases its slot when the read fails after admission', async () => {
		const { app, runtime, admitted } = appOverRealRuntime();

		expect((await app.request(`${route}?path=Missing.md`)).status).toBe(404);
		// Proves the refusal came after a slot was taken, or the next line proves nothing.
		expect(admitted()).toBe(1);
		expect(runtime.inFlightScans()).toBe(0);
	});
});

it.each(BROWSE)('GET %s releases its slot, whether it is served or refused', async (route) => {
	const { app, runtime, admitted } = appOverRealRuntime();
	for (const query of ['', '?path=Missing', '?max_results=1']) {
		await app.request(`${route}${query}`);
	}
	expect(admitted()).toBeGreaterThan(0);
	expect(runtime.inFlightScans()).toBe(0);
});
