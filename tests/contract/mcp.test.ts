/**
 * The MCP adapter, through the official client, the real app, and the real credential store.
 *
 * There is no socket: the client's `fetch` is the endpoint's.
 */

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { describe, expect, it } from 'vitest';

import { createMcpEndpoint } from '../../src/adapters/mcp/endpoint.js';
import { createApp, type AppServices } from '../../src/adapters/http/app.js';
import { CredentialStore, type RoleCredential } from '../../src/core/auth/credentials.js';
import { ChangeJournal } from '../../src/core/journal.js';
import { breakingToolChanges, renderMcpTools } from '../../src/contract/mcp-tools.js';
import { NO_DEPENDENCIES } from '../../src/core/dependencies.js';
import type { FeatureId } from '../../src/toggles.js';
import { MAX_REQUEST_BODY_BYTES } from '../../src/core/limits.js';
import { mockVaultServices } from './fixtures.js';

const URL_ = 'http://127.0.0.1:27124/mcp';

interface Envelope {
	readonly ok: boolean;
	readonly data: Record<string, unknown>;
	readonly error: { readonly code: string; readonly recovery: { readonly action: string; readonly tool?: string } | null };
	readonly meta: Record<string, unknown>;
}

async function setUp(on: { rest: boolean; mcp: boolean } = { rest: true, mcp: true }, features: readonly FeatureId[] = ['context']) {
	let saved: readonly RoleCredential[] = [];
	const journal = new ChangeJournal();
	const store = new CredentialStore(
		{
			read: () => saved,
			write: (next) => {
				saved = next;
				return Promise.resolve();
			},
		},
		() => Date.now(),
	);
	const services: AppServices = {
		...mockVaultServices({ files: [{ path: 'Plan A.md', content: '# Plan\n\nShip the release plan. [[Beta]]' }, { path: 'Beta.md', content: '# Beta' }] }),
		journal,
		transport: { enabled: (id) => on[id] },
		auth: store,
		sessions: store,
		features: { enabled: () => features, dependencies: () => NO_DEPENDENCIES },
	};
	const mcp = createMcpEndpoint(services, store);
	const rest = createApp(services);
	const role = await store.createRole({ label: 'team', role: 'reader', neverExpires: false });

	const connect = async (mode: 'legacy' | 'auto' = 'auto', token = role.token) => {
		const client = new Client({ name: 'test', version: '1' }, { versionNegotiation: { mode } });
		await client.connect(
			new StreamableHTTPClientTransport(new URL(URL_), {
				fetch: (input, init) => mcp.fetch(new Request(input, init)),
				// `host` because there is no socket to add it.
				requestInit: { headers: { host: '127.0.0.1:27124', authorization: `Bearer ${token}` } },
			}),
		);
		// Listed first, because the client then checks every success against its output schema.
		const { tools } = await client.listTools();
		const call = async (name: string, args: Record<string, unknown> = {}) => {
			const result = await client.callTool({ name, arguments: args });
			const envelope = result.structuredContent as Envelope;
			expect(result.content).toEqual([{ type: 'text', text: JSON.stringify(envelope) }]);
			expect(result.isError === true).toBe(!envelope.ok);
			return envelope;
		};
		const open = async (name?: string) =>
			String((await call('open_session', name === undefined ? {} : { name })).data['credential_id']);
		return { client, tools, call, open };
	};
	const post = (headers: Record<string, string> = {}, body: string = '{}') =>
		mcp.fetch(
			new Request(URL_, {
				method: 'POST',
				headers: { host: '127.0.0.1:27124', authorization: `Bearer ${role.token}`, 'content-type': 'application/json', ...headers },
				body,
			}),
		);
	return { store, journal, mcp, rest, role, connect, post };
}

describe.each(['legacy', 'auto'] as const)('a client in %s mode', (mode) => {
	it('opens a session and reads a note as itself', async () => {
		const { store, connect } = await setUp();
		const { client, call, open } = await connect(mode);
		expect(client.getProtocolEra()).toBe(mode === 'legacy' ? 'legacy' : 'modern');

		const session = await open('lead');
		const note = await call('read_note', { session, path: 'Plan A.md' });

		expect(note.ok).toBe(true);
		expect(JSON.stringify(note.data)).toContain('Ship the release plan');
		expect(store.sessions()).toMatchObject([{ id: session, name: 'lead', reads: 1, lastNote: 'Plan A.md' }]);
	});
});

describe('sessions over one connection', () => {
	it('stay separate, one per agent', async () => {
		const { store, connect } = await setUp();
		const { call, open } = await connect();
		const [lead, second] = [await open('lead'), await open('research-2')];
		await call('read_note', { session: second, path: 'Beta.md' });
		expect(store.sessions().map(({ id, reads }) => [id, reads])).toEqual([
			[lead, 0],
			[second, 1],
		]);
	});

	it('are refused identically when missing, malformed, unknown, ended, or another role\'s', async () => {
		const { store, journal, role, connect } = await setUp();
		const { call, open } = await connect();
		const ended = await open();
		store.end(ended);
		const other = await store.createRole({ label: 'other', role: 'reader', neverExpires: false });
		const foreign = store.open(other.credential.id, null).session.id;

		const errors = [];
		for (const session of [undefined, 'x\ny', 'sess_00', ended, foreign, 7]) {
			errors.push((await call('read_note', { ...(session === undefined ? {} : { session }), path: 'Beta.md' })).error);
		}
		expect(errors[0]).toMatchObject({ code: 'AUTH_REQUIRED', recovery: { action: 'open_session', tool: 'open_session' } });
		expect(JSON.stringify(errors[0])).not.toContain('/v1/');
		for (const error of errors) {
			expect(error).toEqual(errors[0]);
		}
		const [entry] = journal.query({ limit: 1 }).entries;
		expect(entry).toMatchObject({ actor: { actorId: role.credential.id }, detail: { transport: 'mcp', operation_id: 'read_note' } });
	});

	it('end with the role credential', async () => {
		const { store, role, connect, post } = await setUp();
		await (await connect()).open();
		await store.revokeRole(role.credential.id);
		expect((await post()).status).toBe(401);
		expect(store.sessions()).toEqual([]);
	});
});

describe('the tool list', () => {
	it('names each tool after its route, and marks what is read-only', async () => {
		const { tools } = await (await setUp()).connect();
		expect(tools.map(({ name, annotations }) => [name, annotations?.readOnlyHint])).toEqual([
			['open_session', false],
			['read_capabilities', true],
			['read_note', true],
			['read_note_links', true],
			['search_text', true],
			['search_metadata', true],
			['read_context', true],
		]);
	});

	it('asks for a session exactly where one is needed, and drops URL wording', async () => {
		const { tools } = await (await setUp()).connect();
		const inputOf = (name: string) => tools.find((tool) => tool.name === name)?.inputSchema;
		expect(inputOf('open_session')?.properties).not.toHaveProperty('session');
		expect(inputOf('read_capabilities')?.required ?? []).toEqual([]);
		expect(inputOf('read_note')?.required).toEqual(['session', 'path']);
		for (const name of ['read_note_links', 'search_text', 'search_metadata', 'read_context']) {
			expect(inputOf(name)?.required).toContain('session');
		}
		expect(inputOf('read_note')?.properties).not.toHaveProperty('max_results');
		expect(JSON.stringify(tools.map(({ inputSchema }) => inputSchema))).not.toMatch(/percent-encoded|\/v1\//);
	});

	it('is self-contained: every reference resolves inside its own schema', async () => {
		const { tools } = await (await setUp()).connect();
		for (const { inputSchema, outputSchema } of tools) {
			for (const schema of [inputSchema, outputSchema]) {
				const defs = (schema as { $defs?: object } | undefined)?.$defs ?? {};
				for (const [, name] of JSON.stringify(schema).matchAll(/"\$ref":"#\/\$defs\/([^"]+)"/g)) {
					expect(defs).toHaveProperty(String(name));
				}
				expect(JSON.stringify(schema)).not.toContain('#/components');
			}
		}
	});

	it('never mentions or returns a token', async () => {
		const { role, connect } = await setUp();
		const { tools, call } = await connect();
		const opened = await call('open_session', { name: 'lead' });
		expect(opened.data).not.toHaveProperty('token');
		expect(JSON.stringify([opened, await call('read_capabilities')])).not.toContain('aic_');
		expect(JSON.stringify(opened)).not.toContain(role.token);
		expect(JSON.stringify(tools.map(({ outputSchema }) => outputSchema))).not.toContain('"token"');
	});
});

describe('the same call over REST and MCP', () => {
	const CALLS: readonly (readonly [string, Record<string, unknown>, string, 'GET' | 'POST'])[] = [
		['read_note', { path: 'Plan A.md' }, '/v1/note?path=Plan%20A.md', 'GET'],
		['read_note', { path: 'Plan A.md', include: 'metadata' }, '/v1/note?path=Plan%20A.md&include=metadata', 'GET'],
		['read_note', { path: 'Missing.md' }, '/v1/note?path=Missing.md', 'GET'],
		['read_note', { path: '../x.md' }, '/v1/note?path=..%2Fx.md', 'GET'],
		['read_note', { path: 'Beta.md', max_response_bytes: 0 }, '/v1/note?path=Beta.md&max_response_bytes=0', 'GET'],
		['read_note', {}, '/v1/note', 'GET'],
		['read_note_links', { path: 'Plan A.md', direction: 'both' }, '/v1/note/links?path=Plan%20A.md&direction=both', 'GET'],
		['read_note_links', { path: 'Beta.md', direction: 'up' }, '/v1/note/links?path=Beta.md&direction=up', 'GET'],
		['search_text', { query: 'release plan' }, '/v1/search/text', 'POST'],
		['search_text', { query: '' }, '/v1/search/text', 'POST'],
		['search_metadata', { tags: ['plan'] }, '/v1/search/metadata', 'POST'],
		['search_metadata', { tags: 'plan' }, '/v1/search/metadata', 'POST'],
		['read_context', { path: 'Plan A.md', purpose: 'test', include: ['content', 'links'] }, '/v1/context', 'POST'],
		['read_context', { path: 'Plan A.md' }, '/v1/context', 'POST'],
	];

	it.each(CALLS)('%s %j agrees', async (tool, args, path, method) => {
		const { store, rest, role, connect } = await setUp();
		const { call, open } = await connect();
		const overMcp = await call(tool, { session: await open(), ...args });
		const { token } = store.open(role.credential.id, null);
		const response = await rest.request(path, {
			method,
			headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
			...(method === 'POST' ? { body: JSON.stringify(args) } : {}),
		});
		const overRest = (await response.json()) as Envelope;
		const comparable = ({ meta, ...body }: Envelope) => ({ ...body, meta: { ...meta, request_id: '' } });
		expect(comparable(overMcp)).toEqual(comparable(overRest));
	});

	it('refuses a switched-off feature by name, though the tool is still listed', async () => {
		const { connect } = await setUp({ rest: true, mcp: true }, []);
		const { call, open } = await connect();
		const refused = await call('read_context', { session: await open(), path: 'Beta.md', purpose: 'x', include: ['content'] });
		expect(refused.error.code).toBe('FEATURE_DISABLED');
	});
});

describe('the committed tool contract', () => {
	const tool = (properties: object, required: string[] = []) => ({ name: 'read', inputSchema: { properties, required } });

	it('is what the endpoint serves', async () => {
		const { tools } = await (await setUp()).connect();
		expect(JSON.parse(renderMcpTools())).toEqual(tools);
	});

	it('breaks when a tool or an input goes, or an input becomes required', () => {
		const before = [tool({ path: {}, include: {} }, ['path'])];
		expect(breakingToolChanges(before, [])).toEqual(['tool read was removed']);
		expect(breakingToolChanges(before, [tool({ path: {} }, ['path'])])).toEqual(['tool read no longer takes include']);
		expect(breakingToolChanges(before, [tool({ path: {}, include: {} }, ['path', 'include'])])).toEqual([
			'tool read now requires include',
		]);
	});

	it('allows a new tool and a new optional input', () => {
		const before = [tool({ path: {} }, ['path'])];
		expect(breakingToolChanges(before, [tool({ path: {}, extra: {} }, ['path']), { name: 'new', inputSchema: {} }])).toEqual([]);
	});
});

describe('the endpoint', () => {
	it('answers 503 when MCP is off, and works when only MCP is on', async () => {
		const off = await (await setUp({ rest: true, mcp: false })).post();
		expect(off.status).toBe(503);
		expect(((await off.json()) as Envelope).error.code).toBe('TRANSPORT_DISABLED');

		const { connect, rest } = await setUp({ rest: false, mcp: true });
		const { call, open } = await connect();
		expect((await call('read_note', { session: await open(), path: 'Beta.md' })).ok).toBe(true);
		expect((await rest.request('/v1/capabilities')).status).toBe(503);
	});

	it.each([
		['a foreign origin', { origin: 'https://evil.example' }],
		['a foreign host', { host: 'evil.example' }],
	])('refuses %s', async (_what, headers) => {
		expect((await (await setUp()).post(headers)).status).toBe(403);
	});

	it('lets a local origin through to the login check', async () => {
		const { post } = await setUp();
		expect((await post({ origin: 'http://localhost:3000', authorization: 'Bearer aic_wrong' })).status).toBe(401);
	});

	it('takes a role credential and nothing else, and journals the refusal', async () => {
		const { store, journal, role, post } = await setUp();
		const session = store.open(role.credential.id, null).token;
		for (const authorization of ['', 'Bearer aic_wrong', `Bearer ${session}`]) {
			const refused = await post({ authorization });
			expect(refused.status).toBe(401);
			expect(refused.headers.get('www-authenticate')).toContain('Bearer');
		}
		expect(journal.query({ limit: 10, operation: 'request_rejected' }).entries).toHaveLength(3);
	});

	it('answers a bare tools/call from an older client, as the load test sends', async () => {
		const { post } = await setUp();
		const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'open_session', arguments: {} } };
		const response = await post({ accept: 'application/json, text/event-stream' }, JSON.stringify(body));
		expect(response.status).toBe(200);
		expect(await response.text()).toContain('credential_id');
	});

	it('caps the body before the SDK reads it', async () => {
		const { post } = await setUp();
		expect((await post({}, JSON.stringify('x'.repeat(MAX_REQUEST_BODY_BYTES)))).status).toBe(413);
	});

	it.each(['GET', 'DELETE'])('answers %s with 405', async (method) => {
		const { mcp, role } = await setUp();
		const headers = { host: '127.0.0.1', authorization: `Bearer ${role.token}` };
		expect((await mcp.fetch(new Request(URL_, { method, headers }))).status).toBe(405);
	});
});
