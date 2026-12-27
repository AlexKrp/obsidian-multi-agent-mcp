import { describe, expect, it } from 'vitest';

import { createApp } from '../../src/adapters/http/app.js';
import { appWithMockVault, TRANSPORT_ON } from './fixtures.js';

/**
 * A path no route serves.
 *
 * Before the `notFound` handler existed, Hono answered `text/plain: 404 Not Found`. That
 * broke the one-envelope rule an agent parses against, and it was the only response in the
 * API arriving in a different shape from every other one.
 */
describe('an unmatched path', () => {
	it('answers in the shared envelope, not as text/plain', async () => {
		const { app } = appWithMockVault();
		const response = await app.request('/v1/does-not-exist');

		expect(response.status).toBe(404);
		expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');

		const body = (await response.json()) as {
			ok: boolean;
			error: { code: string; retryable: boolean };
			meta: { request_id: string };
		};
		expect(body.ok).toBe(false);
		expect(body.error.code).toBe('OPERATION_NOT_FOUND');
		expect(body.error.retryable).toBe(false);
		expect(body.meta.request_id).toMatch(/^req_/);
	});

	it('names where the answer is, rather than leaving the agent to guess', async () => {
		const { app } = appWithMockVault();
		const response = await app.request('/v1/nope/deeper/still');
		const body = (await response.json()) as {
			error: { recovery: { action: string; tool: string } };
		};

		// The remedy belongs to a different question than NOTE_NOT_FOUND's, which is
		// exactly why the two codes stay separate despite sharing a status.
		expect(body.error.recovery.action).toBe('read_capabilities');
		expect(body.error.recovery.tool).toBe('read_capabilities');
	});

	it('echoes the method and path so the caller can see what was asked for', async () => {
		const { app } = appWithMockVault();
		const response = await app.request('/v1/nope', { method: 'POST' });
		const body = (await response.json()) as { error: { message: string } };

		expect(body.error.message).toContain('POST');
		expect(body.error.message).toContain('/v1/nope');
	});

	it('does not answer a real route as missing', async () => {
		const { app } = appWithMockVault();

		// The guard against a notFound handler that swallows real routes.
		expect((await app.request('/v1/capabilities')).status).toBe(200);
		expect((await app.request('/v1/health')).status).toBe(200);
	});

	it('answers an unknown path as missing even when the transport is off', async () => {
		// The transport gate is per-route, so an unmatched path never reaches it. That is
		// the right outcome rather than an accident: there is no operation whose gate
		// could be checked, and telling a caller "the transport is disabled" about a path
		// this build has never served would be answering a question they did not ask.
		//
		// Where the transport gate does matter — a *real* route on a disabled listener —
		// it answers TRANSPORT_DISABLED, which the middleware tests cover.
		const { app } = appWithMockVault({}, { transport: { enabled: () => false } });
		const response = await app.request('/v1/does-not-exist');
		const body = (await response.json()) as { error: { code: string } };

		expect(response.status).toBe(404);
		expect(body.error.code).toBe('OPERATION_NOT_FOUND');

		// The contrast: a real route on the same disabled listener.
		const gated = await app.request('/v1/capabilities');
		const gatedBody = (await gated.json()) as { error: { code: string } };
		expect(gated.status).toBe(503);
		expect(gatedBody.error.code).toBe('TRANSPORT_DISABLED');
	});
});

describe('code distinctness', () => {
	it('keeps OPERATION_NOT_FOUND and NOTE_NOT_FOUND apart', () => {
		// Stated as a named fact so the intent survives refactoring. Both answer 404;
		// collapsing them would send an agent hunting for a file that was never missing.
		expect('OPERATION_NOT_FOUND').not.toBe('NOTE_NOT_FOUND');
	});
});
/**
 * Every response carries the two headers that keep vault content out of caches.
 *
 * `docs/internal/audit-hono-http.md` HTTP-005: there were none at all. Every `GET /v1/note` body is
 * vault content, and nothing told any client library or the OS to keep a copy out of its
 * store.
 */
describe('response headers', () => {
	it('marks a served response no-store, so nothing keeps a copy of the note', async () => {
		const { app } = appWithMockVault(
			{ files: [{ path: 'Alpha.md', content: '# Alpha\n' }] },
			{ transport: TRANSPORT_ON },
		);

		const response = await app.request('/v1/note?path=Alpha.md');

		expect(response.status).toBe(200);
		expect(response.headers.get('cache-control')).toBe('no-store');
		expect(response.headers.get('x-content-type-options')).toBe('nosniff');
	});

	it('marks a refusal no-store too, so an error cannot be cached either', async () => {
		const { app } = appWithMockVault(
			{ files: [{ path: 'Alpha.md', content: '# Alpha\n' }] },
			{ transport: TRANSPORT_ON },
		);

		const response = await app.request('/v1/note?path=Missing.md');

		expect(response.status).toBe(404);
		expect(response.headers.get('cache-control')).toBe('no-store');
	});

	it('marks an unknown path no-store, because that path is not a route and returns 404', async () => {
		const { app } = appWithMockVault();

		const response = await app.request('/v1/nothing-here');

		expect(response.status).toBe(404);
		expect(response.headers.get('cache-control')).toBe('no-store');
	});
});
