/** Every request leaves one line that says what the client got, and nothing secret is in any of them. */

import { readdirSync, readFileSync } from 'node:fs';

import type { App, MetadataCache, Vault } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';

import { createApp } from '../../src/adapters/http/app.js';
import { createMcpEndpoint } from '../../src/adapters/mcp/endpoint.js';
import type { RequestRecord } from '../../src/core/log.js';
import { createApiLog } from '../../src/integrations/api-log.js';
import { createTemplaterPort } from '../../src/integrations/obsidian-templater.js';
import { createObsidianVaultPorts } from '../../src/integrations/obsidian-vault.js';
import { RequestLog } from '../../src/integrations/request-log.js';
import { CredentialStore, type RoleCredential } from '../../src/core/auth/credentials.js';
import { NO_DEPENDENCIES } from '../../src/core/dependencies.js';
import { revisionOf } from '../../src/core/vault/revision.js';
import { mockVaultServices } from './fixtures.js';
import { createMockApp } from '../mocks/obsidian.js';
import { openChanges, temporaryFolder } from '../support/changes-harness.js';
import { MCP_URL, setUp } from '../support/mcp-harness.js';
import { fakeTemplater, withPlugins } from '../support/plugins.js';

describe('over REST', () => {
	it.each([
		['a read', '/v1/note?path=Beta.md', { operation: 'read_note', status: 200, code: null, path: 'Beta.md' }],
		['a missing note', '/v1/note?path=No.md', { operation: 'read_note', status: 404, code: 'NOTE_NOT_FOUND', path: 'No.md' }],
		['wrong parameters', '/v1/note', { operation: 'read_note', status: 400, code: 'INVALID_ARGUMENT', path: null }],
		['an unknown address', '/v1/nothing?path=x', { operation: 'GET /v1/nothing', status: 404, code: 'OPERATION_NOT_FOUND' }],
	])('%s is one line', async (_what, address, wanted) => {
		const { rest, log, store, role } = await setUp();
		const opened = await rest.request('/v1/sessions', { method: 'POST', headers: { authorization: `Bearer ${role.token}`, 'content-type': 'application/json' }, body: '{}' });
		const { data } = (await opened.json()) as { data: { token: string } };
		log.request.mockClear();
		const response = await rest.request(address, { headers: { authorization: `Bearer ${data.token}`, 'x-client-id': 'cli' } });
		const text = await response.text();

		expect(log.request).toHaveBeenCalledOnce();
		const record = log.request.mock.calls[0]?.[0] as RequestRecord;
		expect(record).toMatchObject({ ...wanted, transport: 'rest', client_id: 'cli' });
		expect(record.request_id).toBe((JSON.parse(text) as { meta: { request_id: string } }).meta.request_id);
		expect(record.bytes).toBe(Buffer.byteLength(text));
		if (wanted.operation === 'read_note') {
			expect(record.actor_id).toBe(store.sessions()[0]?.id);
			expect(record.parent_id).toBe(role.credential.id);
		}
	});

	it('a refused caller and an unexpected fault are one line each', async () => {
		const request = vi.fn();
		const log = { request, error: vi.fn(), debug: vi.fn() };
		const runtime = { vaultRevision: () => { throw new TypeError('x'); } } as never;
		const search = { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"query":"x"}' };
		const services = { ...mockVaultServices(), log, runtime };
		await createApp({ ...services, transport: { enabled: () => true } }).request('/v1/search/text', search);
		await createApp({ ...services, transport: { enabled: () => false } }).request('/v1/search/text', search);
		expect(request.mock.calls.map(([record]) => record as RequestRecord)).toMatchObject([
			{ operation: 'search_text', status: 500, code: 'INTERNAL_ERROR' },
			{ operation: 'search_text', status: 503, code: 'TRANSPORT_DISABLED', actor_id: 'anonymous' },
		]);
	});
});

describe('over MCP', () => {
	it('a tool call is one line under the name of the tool, whether it works or not', async () => {
		const { connect, log } = await setUp();
		const { call, open } = await connect();
		const session = await open();
		log.request.mockClear();
		await call('read_note', { session, path: 'Beta.md' });
		await call('read_note', { session, path: 'No.md' });
		await call('read_note', { session });
		expect(log.request.mock.calls.map(([record]) => record)).toMatchObject([
			{ transport: 'mcp', operation: 'read_note', status: 200, path: 'Beta.md', actor_id: session },
			{ transport: 'mcp', operation: 'read_note', status: 404, code: 'NOTE_NOT_FOUND' },
			{ transport: 'mcp', operation: 'read_note', status: 400, code: 'INVALID_ARGUMENT' },
		]);
	});

	it('what never became a tool call is one line too', async () => {
		const { connect, post, log, role } = await setUp();
		const { client } = await connect();
		log.request.mockClear();
		await client.callTool({ name: 'no_such_tool', arguments: {} }).catch(() => undefined);
		await post({ host: 'evil.example' });
		await post({ origin: 'https://evil.example' });
		await post({ authorization: 'Bearer wrong' });
		expect(log.request.mock.calls.map(([record]) => record)).toMatchObject([
			{ operation: 'no_such_tool', status: 404, code: 'OPERATION_NOT_FOUND', actor_id: role.credential.id },
			{ operation: 'mcp', status: 403, actor_id: 'anonymous' },
			{ operation: 'mcp', status: 403, actor_id: 'anonymous' },
			{ operation: 'mcp', status: 401, code: 'AUTH_REQUIRED', actor_id: 'anonymous' },
		]);
	});
});

describe('nothing secret', () => {
	it('reaches the files, and the token does not reach the console', async () => {
		const shown = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn')].map((spy) => spy.mockImplementation(() => {}));
		const mock = createMockApp({
			files: [
				{ path: 'A.md', content: 'SECRET-NOTE' },
				{ path: 'Broken.md', readError: 'SECRET-ERROR' },
				{ path: 'Templates/T.md', content: `<% (() => { throw new Error('SECRET-TEMPLATE') })() %>` },
			],
		});
		withPlugins(mock, { 'templater-obsidian': fakeTemplater(mock, 'Templates').plugin });
		const folder = `${temporaryFolder()}/logs`;
		const kept = new RequestLog({ folder, isOn: () => true, now: () => Date.now(), onProblem: () => {} });
		const log = createApiLog(() => true, (line) => kept.write(line));
		const changes = await openChanges({ mock, log, templates: createTemplaterPort(mock as unknown as App) });
		let saved: readonly RoleCredential[] = [];
		const store = new CredentialStore({ read: () => saved, write: async (next) => { saved = next; } }, () => Date.now());
		const { token } = await store.createRole({ label: 'team', role: 'writer', neverExpires: false });
		const services = {
			...mockVaultServices(),
			log,
			vault: createObsidianVaultPorts(mock.vault as unknown as Vault, mock.metadataCache as unknown as MetadataCache, log),
			changes: changes.service,
			journal: changes.journal,
			transport: { enabled: () => true },
			auth: store,
			sessions: store,
			features: { enabled: () => ['context', 'changes', 'templates'] as const, dependencies: () => ({ ...NO_DEPENDENCIES, templater: true }) },
		};
		const rest = createApp(services);
		const send = async (path: string, bearer: string, body?: object) => {
			const headers = { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' };
			return rest.request(path, body === undefined ? { headers } : { method: 'POST', headers, body: JSON.stringify(body) });
		};
		const opened = (await (await send('/v1/sessions', token, {})).json()) as { data: { token: string } };
		const session = opened.data.token;
		const statuses = [];
		for (const [path, body] of [
			['/v1/note?path=A.md'],
			['/v1/note?path=Broken.md'],
			['/v1/note?path=A.md&SECRET-QUERY=1'],
			['/v1/search/text', { query: 'SECRET-SEARCH' }],
			['/v1/search/text', { 'SECRET-FIELD': 1 }],
			['/v1/changes', { path: 'A.md', expected_revision: revisionOf('SECRET-NOTE'), operation: { type: 'replace_text', find: 'SECRET-NOTE', replace: 'SECRET-NEW', expected_count: 1 } }],
			['/v1/changes', { path: 'New.md', expected_revision: null, operation: { type: 'create_from_template', template: 'Templates/T.md', answers: { q: 'SECRET-ANSWER' } } }],
		] as const) {
			statuses.push((await send(path, session, body)).status);
		}
		const mcp = createMcpEndpoint(services, store);
		await mcp.fetch(new Request(MCP_URL, { method: 'POST', headers: { host: '127.0.0.1:27124', authorization: `Bearer ${token}SECRET-TOKEN`, 'content-type': 'application/json' }, body: '{}' }));
		await kept.flush();

		const text = readdirSync(folder).map((name) => readFileSync(`${folder}/${name}`, 'utf8')).join('');
		const said = JSON.stringify(shown.flatMap((spy) => spy.mock.calls), (_key, value: unknown) =>
			value instanceof Error ? [value.message, value.stack, value.cause] : value,
		);
		shown.forEach((spy) => spy.mockRestore());
		// Otherwise a test that sent nothing would pass.
		expect(statuses.slice(0, 5)).toEqual([200, 500, 400, 200, 400]);
		expect(statuses[5]).toBe(200);
		expect(statuses[6]).toBeGreaterThanOrEqual(400);
		expect(text.split('\n').filter((line) => line.includes('"event":"request"'))).toHaveLength(9);
		expect(text).toContain('"event":"error"');
		expect(text).not.toContain('SECRET');
		for (const secret of [token, session, 'SECRET-TOKEN']) {
			expect(text).not.toContain(secret);
			expect(said).not.toContain(secret);
		}
	});
});
