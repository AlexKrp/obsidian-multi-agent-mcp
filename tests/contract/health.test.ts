/**
 * `GET /v1/health` — liveness, and the promise that it costs nothing.
 *
 * ## The claim under test is a negative one
 *
 * A health check that reads the vault is a health check that can fail for the wrong reason: a
 * slow disk, a large vault, or a metadata cache mid-rebuild would each report the API as down
 * while it answers everything else perfectly. So the interesting assertions are the ones that
 * count what the route *did not* do — measured through the mock harness's read ledger rather
 * than asserted as a comment.
 *
 * ## The counters are real readings, not placeholders
 *
 * `in_flight_scans` and `vault_revision` come from the `RuntimeStatus` seam, which is composed
 * per test rather than defaulted. Asserting the composed values is what proves the response
 * *reports what the seam says* rather than a constant that happens to be right for the
 * unmodified app — and the default is asserted separately to be `0`, which is the honest answer
 * for a build in which nothing scans and nothing writes.
 */

import { describe, expect, it } from 'vitest';

import { createApp } from '../../src/adapters/http/app.js';
import { LIMITS } from '../../src/core/limits.js';
import {
	appWithMockVault,
	FIXED_NOW_MS,
	fixedEnvironment,
	readFailure,
	readSuccess,
	TRANSPORT_ON,
} from './fixtures.js';

interface HealthBody {
	readonly status: 'ok';
	readonly started_at: number;
	readonly uptime_ms: number;
	readonly transports: readonly { readonly id: string; readonly enabled: boolean; readonly base_path: string }[];
	readonly in_flight_scans: number;
	readonly vault_revision: number;
}

describe('GET /v1/health', () => {
	it('serves the status on GET and nothing else', async () => {
		const { app, mock } = appWithMockVault();

		const response = await app.request('/v1/health');

		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toContain('application/json');
		for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
			expect((await app.request('/v1/health', { method })).status).not.toBe(200);
		}
		expect(mock.reads.total).toBe(0);
	});

	it('costs no file read, which is what makes it a health check', async () => {
		// Asserted through the harness, not in a comment. `MockReadLedger` records every call
		// on either read path, so a route that reached the vault would leave a trace here even
		// if it discarded the result.
		const { app, mock } = appWithMockVault({
			files: [
				{ path: 'Projects/Roadmap.md', content: '# Goals' },
				{ path: 'Projects/Research.md', content: '# Notes' },
			],
		});

		const body = await readSuccess<HealthBody>(await app.request('/v1/health'));

		expect(body.data.status).toBe('ok');
		expect(mock.reads.total).toBe(0);
	});

	it('answers with no vault composed at all', async () => {
		// The strongest available proof that the request path contains no vault read: there is
		// nothing to read. `requireVault` would answer `INTERNAL_ERROR` for a note read reached
		// this way, so a 200 here means health never asked.
		const app = createApp({ transport: TRANSPORT_ON, environment: fixedEnvironment() });

		const body = await readSuccess<HealthBody>(await app.request('/v1/health'));

		expect(body.data.status).toBe('ok');
	});

	it('reports the transports actually listening, re-read on every request', async () => {
		// docs/internal/transport.md: a transport setting hot-applies. A cached answer would report a
		// surface the user has just switched off, which is the one thing this endpoint must
		// never do — so the switch is flipped between two requests on one app.
		const state = { mcp: true };
		const { app } = appWithMockVault({}, { transport: { enabled: (id) => id === 'rest' || state.mcp } });

		const before = await readSuccess<HealthBody>(await app.request('/v1/health'));
		expect(before.data.transports.find((entry) => entry.id === 'mcp')?.enabled).toBe(true);

		state.mcp = false;

		const after = await readSuccess<HealthBody>(await app.request('/v1/health'));
		expect(after.data.transports.find((entry) => entry.id === 'mcp')?.enabled).toBe(false);
		// `rest` was on for both requests, so the route was reachable throughout — a cached
		// snapshot could not have produced the second answer.
		expect(after.data.transports.find((entry) => entry.id === 'rest')?.enabled).toBe(true);
	});

	it('reports the counters the runtime seam gives it, not constants', async () => {
		const { app } = appWithMockVault(
			{},
			{
				runtime: {
					inFlightScans: () => 2,
					vaultRevision: () => 41,
				},
			},
		);

		const body = await readSuccess<HealthBody>(await app.request('/v1/health'));

		expect(body.data.in_flight_scans).toBe(2);
		expect(body.data.vault_revision).toBe(41);
	});

	it('reports zero scans and revision zero when nothing is composed', async () => {
		// The honest default for a Phase 1 build: no scanner exists, and nothing writes. A
		// stand-in that answered from the wrong source would be worse than none, so the default
		// is a number that is *true* rather than a placeholder that will one day be wrong.
		const { app } = appWithMockVault();

		const body = await readSuccess<HealthBody>(await app.request('/v1/health'));

		expect(body.data.in_flight_scans).toBe(0);
		expect(body.data.vault_revision).toBe(0);
	});

	it('measures uptime from the first request, because createApp may not read a clock', async () => {
		// `createApp` reads nothing at registration time, which `tests/unit/middleware.test.ts`
		// proves by handing it services whose `now` throws. So the start time is taken on the
		// first health check, and the first response honestly reports `uptime_ms: 0`.
		const { app } = appWithMockVault();

		const first = await readSuccess<HealthBody>(await app.request('/v1/health'));
		const second = await readSuccess<HealthBody>(await app.request('/v1/health'));

		expect(first.data.started_at).toBeGreaterThanOrEqual(FIXED_NOW_MS);
		expect(first.data.uptime_ms).toBe(0);
		// The clock advances per correlation id, so the second reading is strictly later: the
		// start time was memoised rather than re-taken.
		expect(second.data.started_at).toBe(first.data.started_at);
		expect(second.data.uptime_ms).toBeGreaterThan(first.data.uptime_ms);
	});

	it('is per app, so two apps do not report each other uptime', async () => {
		// A module-level memo would be shared by every app in the process, so a test and the
		// plugin would report each other's start time. The closure in `registerHealth` is the
		// same argument `CheckChain.begunByRequest` makes for its own per-request state.
		const first = appWithMockVault({}, { environment: fixedEnvironment(1_000) });
		const second = appWithMockVault({}, { environment: fixedEnvironment(9_000_000) });

		const a = await readSuccess<HealthBody>(await first.app.request('/v1/health'));
		const b = await readSuccess<HealthBody>(await second.app.request('/v1/health'));

		// Compared, not equated to a base: the chain reads the clock once per correlation id
		// before the handler does, so the exact reading is an implementation detail. What
		// matters is that the two apps do not share one start time.
		expect(a.data.started_at).not.toBe(b.data.started_at);
		expect(a.data.started_at).toBeLessThan(b.data.started_at);
		expect(a.data.uptime_ms).toBe(0);
		expect(b.data.uptime_ms).toBe(0);
	});

	it('declares no truncation metadata, because nothing here is budgetable', async () => {
		// Six fields whose size does not depend on the vault. `truncated: false` would be a
		// field that can never vary, and a field that cannot vary teaches an agent to read it
		// without checking whether it was there — see `src/core/envelope.ts`.
		const { app } = appWithMockVault();

		const body = await readSuccess<HealthBody>(await app.request('/v1/health'));

		expect('truncated' in body.meta).toBe(false);
		expect('omitted' in body.meta).toBe(false);
		expect('returned_bytes' in body.meta).toBe(false);
		expect('next_cursor' in body.meta).toBe(false);
	});

	it('carries the envelope meta every response carries', async () => {
		const { app } = appWithMockVault();

		const body = await readSuccess<HealthBody>(await app.request('/v1/health'));

		expect(body.ok).toBe(true);
		expect(body.meta.api_version).toBe('v1');
		expect(body.meta.warnings).toEqual([]);
		expect(Object.keys(body.meta).sort()).toEqual(['api_version', 'request_id', 'warnings']);
	});

	it('refuses a disabled listener with a named remedy', async () => {
		const { app } = appWithMockVault({}, { transport: { enabled: () => false } });

		const body = await readFailure(await app.request('/v1/health'), 503, 'TRANSPORT_DISABLED');

		expect(body.error.recovery).toEqual({
			action: 'enable_transport',
			tool: 'read_capabilities',
			parameters: { transport: 'rest' },
		});
		expect(body.error.retryable).toBe(false);
	});

	it('agrees with the capabilities report about the same surfaces', async () => {
		// One concept of "the REST transport is on". Two spellings of it across two endpoints
		// would be one more thing for an agent to get wrong, and the health report exists to be
		// the cheap one an agent polls.
		const { app } = appWithMockVault({}, { transport: { enabled: (id) => id === 'rest' } });

		const health = await readSuccess<HealthBody>(await app.request('/v1/health'));
		const capabilities = await readSuccess<{ transports: HealthBody['transports'] }>(
			await app.request('/v1/capabilities'),
		);

		expect(health.data.transports).toEqual(capabilities.data.transports);
	});

	it('publishes no limit of its own, because limits are one published block', async () => {
		// `GET /v1/capabilities` is the discovery endpoint and owns `limits`. A second copy here
		// would be a second block to keep in step — which is the drift `src/core/limits.ts`
		// exists to prevent.
		const { app } = appWithMockVault();

		const body = await readSuccess<HealthBody>(await app.request('/v1/health'));

		expect(Object.keys(body.data).sort()).toEqual([
			'in_flight_scans',
			'started_at',
			'status',
			'transports',
			'uptime_ms',
			'vault_revision',
		]);
		expect(LIMITS.max_bytes_per_response).toBeGreaterThan(0);
	});
});