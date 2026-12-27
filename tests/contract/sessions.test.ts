/**
 * Roles, sessions, and the login check, through the real app, credential store, and limiter.
 *
 * The three describe blocks at the top are the Phase 3 exit check in docs/internal/roadmap.md.
 */

import { describe, expect, it } from 'vitest';

import { CredentialStore, type Role, type RoleCredential } from '../../src/core/auth/credentials.js';
import { buildOpenApiDocument } from '../../src/contract/document.js';
import { createRuntime } from '../../src/core/runtime.js';
import { appWithMockVault, defaultSearchRuntime, fixedEnvironment, readFailure, readSuccess } from './fixtures.js';

interface SessionBody {
	readonly credential_id: string;
	readonly parent_id: string;
	readonly opened_by: string | null;
	readonly name: string | null;
	readonly scopes: readonly string[];
	readonly folder: string | null;
	readonly expires_at: string;
	readonly token: string;
}

async function appWithRole(role: Role = 'reader') {
	let saved: readonly RoleCredential[] = [];
	const environment = fixedEnvironment();
	const store = new CredentialStore(
		{
			read: () => saved,
			write: (next) => {
				saved = next;
				return Promise.resolve();
			},
		},
		() => environment.now(),
	);
	const runtime = createRuntime();
	const { app, journal } = appWithMockVault(
		{ files: [{ path: 'Alpha.md', content: '# Alpha' }] },
		{
			environment,
			auth: store,
			sessions: store,
			features: {
				enabled: () => ['context'],
				dependencies: () => ({ 'smart-connections': true, templater: true, dataview: true }),
			},
			search: {
				...defaultSearchRuntime(),
				admit: ({ deadlineAtMs, ...request }) =>
					runtime.admit({ ...request, ...(deadlineAtMs === null ? {} : { deadlineAtMs }) }),
			},
		},
	);
	const { credential, token } = await store.createRole({ label: 'team', role, neverExpires: false });

	const get = async (path: string, bearer?: string): Promise<Response> =>
		app.request(path, bearer === undefined ? {} : { headers: { authorization: `Bearer ${bearer}` } });
	const post = async (path: string, bearer: string, body: object): Promise<Response> =>
		app.request(path, {
			method: 'POST',
			headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
			body: JSON.stringify(body),
		});
	const open = async (name?: string): Promise<SessionBody> => {
		const response = await post('/v1/sessions', token, name === undefined ? {} : { name });
		expect(response.status).toBe(201);
		return ((await response.json()) as { data: SessionBody }).data;
	};
	return { store, runtime, journal, credential, roleToken: token, get, post, open, environment };
}

const NOTE = '/v1/note?path=Alpha.md';

describe('two sessions from one role credential', () => {
	it('appear separately, to the user and in the journal', async () => {
		const { store, journal, credential, open } = await appWithRole();
		const lead = await open('lead');
		const second = await open();

		expect(lead.credential_id).not.toBe(second.credential_id);
		expect(store.sessions().map((each) => [each.id, each.name])).toEqual([
			[lead.credential_id, 'lead'],
			[second.credential_id, null],
		]);
		const entries = journal.query({ limit: 10, operation: 'session_opened' }).entries;
		expect(entries.map((entry) => entry.actor)).toEqual([
			{ actorId: second.credential_id, parentId: credential.id, tier: 'session', clientId: null, sessionId: null },
			{ actorId: lead.credential_id, parentId: credential.id, tier: 'session', clientId: null, sessionId: null },
		]);
		expect(entries[1]?.detail).toMatchObject({ credential_label: 'team', session_name: 'lead' });
	});

	it('each have their own limits', async () => {
		const { runtime, environment, get, open } = await appWithRole();
		const busy = await open();
		const idle = await open();
		// Spend the first session's whole read budget.
		const held = await runtime.admit({
			credentialId: busy.credential_id,
			expectedCost: 2000,
			now: () => environment.now(),
			yieldToEventLoop: () => Promise.resolve(),
		});
		held.release();

		await readFailure(await get(NOTE, busy.token), 429, 'RATE_LIMITED');
		await readSuccess(await get(NOTE, idle.token));
	});
});

describe('scopes', () => {
	it('gives a session its role scopes and nothing more, so a reader holds no write scope', async () => {
		const reader = await (await appWithRole('reader')).open();
		expect(reader.scopes).toEqual(['vault:read', 'metadata:read', 'search:read', 'links:read']);
		const writer = await (await appWithRole('writer')).open();
		expect(writer.scopes).toEqual([...reader.scopes, 'vault:create', 'vault:update', 'vault:delete', 'metadata:write']);
	});
});

describe('a session opened with a session', () => {
	it('holds what its opener passed on, and says so', async () => {
		const { post, get, open, journal, store } = await appWithRole('writer');
		const lead = await open('lead');
		const response = await post('/v1/sessions', lead.token, { name: 'w1', rights: 'write', folder: 'Projects/X/' });
		expect(response.status).toBe(201);
		const { data } = (await response.json()) as { data: SessionBody };
		expect(data).toMatchObject({ folder: 'Projects/X', parent_id: lead.parent_id, opened_by: lead.credential_id });
		expect(lead.opened_by).toBeNull();
		expect(data.scopes).not.toContain('vault:delete');
		expect((await readSuccess<{ caller: unknown }>(await get('/v1/capabilities', data.token))).data.caller).toMatchObject({ folder: 'Projects/X', scopes: data.scopes });
		expect(journal.query({ limit: 1, operation: 'session_opened' }).entries[0]?.detail).toMatchObject({ opened_by: lead.credential_id, folder: 'Projects/X' });

		await readFailure(await post('/v1/sessions', data.token, {}), 403, 'PERMISSION_DENIED');
		await readFailure(await post('/v1/sessions', lead.token, { folder: 'Projects' }), 400, 'INVALID_ARGUMENT');
		await readFailure(await post('/v1/sessions', lead.token, { rights: 'write', folder: '../x' }), 400, 'INVALID_PATH');
		store.end(lead.credential_id);
		await readFailure(await post('/v1/sessions', lead.token, {}), 401, 'AUTH_REQUIRED');
		await readFailure(await get(NOTE, data.token), 401, 'AUTH_REQUIRED');
	});
});

it('has no route that answers for the user', () => {
	const paths = buildOpenApiDocument().paths ?? {};
	expect(Object.entries(paths).filter(([path]) => path.includes('session')).map(([path, item]) => [path, Object.keys(item)])).toEqual([['/v1/sessions', ['post']]]);
});

describe('revoking the role credential', () => {
	it('ends every session it opened on their next request', async () => {
		const { store, credential, roleToken, get, post, open } = await appWithRole();
		const sessions = [await open(), await open()];
		for (const { token } of sessions) {
			await readSuccess(await get(NOTE, token));
		}

		await store.revokeRole(credential.id);

		for (const { token } of sessions) {
			await readFailure(await get(NOTE, token), 401, 'AUTH_REQUIRED');
		}
		await readFailure(await post('/v1/sessions', roleToken, {}), 401, 'AUTH_REQUIRED');
		expect(store.sessions()).toEqual([]);
	});
});

describe('the login check', () => {
	it('refuses a missing token, a wrong one, and a role credential identically', async () => {
		const { roleToken, get } = await appWithRole();
		const errors = [];
		for (const token of [undefined, 'aic_wrong', roleToken]) {
			errors.push((await readFailure(await get(NOTE, token), 401, 'AUTH_REQUIRED')).error);
		}
		expect(errors[0]?.recovery?.action).toBe('open_session');
		expect(errors[1]).toEqual(errors[0]);
		expect(errors[2]).toEqual(errors[0]);
	});

	it('journals which role credential was refused, and never a token', async () => {
		const { journal, credential, roleToken, get } = await appWithRole();
		await get(NOTE, roleToken);
		const [entry] = journal.query({ limit: 1 }).entries;
		expect(entry?.actor.actorId).toBe(credential.id);
		expect(JSON.stringify(entry)).not.toContain(roleToken);
	});

	it('opens no session for a token it does not know', async () => {
		const { post } = await appWithRole();
		const body = await readFailure(await post('/v1/sessions', 'aic_wrong', {}), 401, 'AUTH_REQUIRED');
		expect(body.error.recovery?.action).toBe('mint_credential');
	});

	it('leaves discovery open, and names the caller only when it knows one', async () => {
		const { roleToken, get, open } = await appWithRole();
		const { token, credential_id, expires_at } = await open();
		const callerOf = async (bearer?: string) =>
			(await readSuccess<{ caller?: Record<string, unknown> }>(await get('/v1/capabilities', bearer))).data.caller;

		expect(await callerOf()).toBeUndefined();
		expect(await callerOf('aic_wrong')).toBeUndefined();
		expect(await callerOf(roleToken)).toMatchObject({ tier: 'scoped', label: 'team' });
		const caller = await callerOf(token);
		expect(caller).toMatchObject({ tier: 'session', credential_id });
		expect(Date.parse(String(caller?.['expires_at']))).toBeGreaterThanOrEqual(Date.parse(expires_at));
	});

	it.each(['/v1/health', '/v1/audit', '/v1/search/status', '/v1/revision?path=Alpha.md'])(
		'protects GET %s',
		async (path) => {
			const { get, open } = await appWithRole();
			await readFailure(await get(path), 401, 'AUTH_REQUIRED');
			await readSuccess(await get(path, (await open()).token));
		},
	);
});

describe('POST /v1/sessions', () => {
	it('refuses a name over the published length', async () => {
		const { roleToken, post } = await appWithRole();
		await readFailure(await post('/v1/sessions', roleToken, { name: 'x'.repeat(65) }), 400, 'INVALID_ARGUMENT');
	});
});

describe('the live session counters', () => {
	const READS: readonly (readonly [string, object | null, string | null])[] = [
		['/v1/note?path=Alpha.md', null, 'Alpha.md'],
		['/v1/revision?path=Alpha.md', null, 'Alpha.md'],
		['/v1/note/structure?path=Alpha.md', null, 'Alpha.md'],
		['/v1/note/properties?path=Alpha.md', null, 'Alpha.md'],
		['/v1/note/links?path=Alpha.md', null, 'Alpha.md'],
		['/v1/context', { path: 'Alpha.md', purpose: 'test', include: ['content'] }, 'Alpha.md'],
		['/v1/search/text', { query: 'Alpha' }, null],
		['/v1/search/metadata', { tags: ['load'] }, null],
	];

	it.each(READS)('counts a read through %s', async (path, body, lastNote) => {
		const { store, get, post, open } = await appWithRole();
		const { token } = await open();
		const response = body === null ? await get(path, token) : await post(path, token, body);
		await readSuccess(response);
		expect(store.sessions()[0]).toMatchObject({ reads: 1, lastNote });
	});

	it('does not count a note that was not there', async () => {
		const { store, get, open } = await appWithRole();
		await get('/v1/note?path=Missing.md', (await open()).token);
		expect(store.sessions()[0]).toMatchObject({ reads: 0, lastNote: null });
	});
});
