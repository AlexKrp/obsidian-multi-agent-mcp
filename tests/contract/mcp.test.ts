/**
 * The MCP adapter, through the official client, the real app, and the real credential store.
 *
 * There is no socket: the client's `fetch` is the endpoint's.
 */

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { App } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';

import { createMcpEndpoint } from '../../src/adapters/mcp/endpoint.js';
import { createApp, type AppServices } from '../../src/adapters/http/app.js';
import { CredentialStore, type RoleCredential } from '../../src/core/auth/credentials.js';
import { breakingToolChanges, renderMcpTools } from '../../src/contract/mcp-tools.js';
import { NO_DEPENDENCIES } from '../../src/core/dependencies.js';
import type { FeatureId } from '../../src/toggles.js';
import { MAX_CHANGE_BODY_BYTES, MAX_REQUEST_BODY_BYTES } from '../../src/core/limits.js';
import { createObsidianAppPort } from '../../src/integrations/obsidian-app.js';
import { createSmartConnectionsPort } from '../../src/integrations/obsidian-smart-connections.js';
import { openChanges } from '../support/changes-harness.js';
import { mockVaultServices, portsOver } from './fixtures.js';

const URL_ = 'http://127.0.0.1:27124/mcp';

interface Envelope {
	readonly ok: boolean;
	readonly data: Record<string, unknown>;
	readonly error: { readonly code: string; readonly recovery: { readonly action: string; readonly tool?: string } | null };
	readonly meta: Record<string, unknown>;
}

const PLAN_A = '# Plan\n\nShip the release plan. [[Beta]]';

async function setUp(
	on: { rest: boolean; mcp: boolean } = { rest: true, mcp: true },
	features: readonly FeatureId[] = ['context', 'changes', 'delete'],
	as: RoleCredential['role'] = 'writer',
) {
	let saved: readonly RoleCredential[] = [];
	const changes = await openChanges({ files: [{ path: 'Plan A.md', content: PLAN_A }, { path: 'Beta.md', content: '# Beta' }] });
	const { journal } = changes;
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
	const log = { error: vi.fn(), debug: vi.fn() };
	const services: AppServices = {
		...mockVaultServices(),
		log,
		vault: portsOver(changes.mock),
		semantic: createSmartConnectionsPort(changes.mock as unknown as App),
		obsidian: createObsidianAppPort(changes.mock as unknown as App, () => null),
		changes: changes.service,
		journal,
		transport: { enabled: (id) => on[id] },
		auth: store,
		sessions: store,
		features: { enabled: () => features, dependencies: () => NO_DEPENDENCIES },
	};
	const mcp = createMcpEndpoint(services, store);
	const rest = createApp(services);
	const role = await store.createRole({ label: 'team', role: as, neverExpires: false });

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
	return { store, journal, log, changes, mcp, rest, role, connect, post };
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
			['list_folder', true],
			['list_tags', true],
			['list_properties', true],
			['find_daily_note', true],
			['read_workspace', true],
			['open_note', false],
			['search_semantic', true],
			['change_note', false],
			['plan_changes', true],
			['apply_changes', false],
			['undo_changes', false],
		]);
		for (const name of ['change_note', 'apply_changes', 'undo_changes']) {
			expect(tools.find((tool) => tool.name === name)?.annotations).toMatchObject({ destructiveHint: true, idempotentHint: true });
		}
	});

	it('asks for a session exactly where one is needed, and drops URL wording', async () => {
		const { tools } = await (await setUp()).connect();
		const inputOf = (name: string) => tools.find((tool) => tool.name === name)?.inputSchema;
		expect(inputOf('open_session')?.properties).not.toHaveProperty('session');
		expect(inputOf('read_capabilities')?.required ?? []).toEqual([]);
		expect(inputOf('read_note')?.required).toEqual(['session', 'path']);
		for (const name of ['read_note_links', 'search_text', 'search_metadata', 'read_context', 'plan_changes', 'apply_changes', 'undo_changes']) {
			expect(inputOf(name)?.required).toContain('session');
		}
		expect(inputOf('read_note')?.properties).not.toHaveProperty('max_results');
		expect(JSON.stringify(tools.map(({ inputSchema }) => inputSchema))).not.toMatch(/percent-encoded|\/v1\//);
	});

	it('fits a note with empty properties and dates, which the client checks', async () => {
		const { changes, connect } = await setUp();
		await changes.mock.vault.create('Dated.md', '---\ndue:\ncreated: 2026-12-25\nlist: [a, null]\n---\nText');
		const { call, open } = await connect();
		const session = await open();
		expect((await call('read_note', { session, path: 'Dated.md' })).data['properties']).toEqual({ due: null, created: '2026-12-25', list: ['a', null] });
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
				expect(JSON.stringify(schema)).not.toContain('discriminator');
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
		['read_note', { path: 'Plan A.md', content_from: 8 }, '/v1/note?path=Plan%20A.md&content_from=8', 'GET'],
		['list_folder', {}, '/v1/folder', 'GET'],
		['list_folder', { path: 'Missing' }, '/v1/folder?path=Missing', 'GET'],
		['list_tags', { max_results: 5 }, '/v1/tags?max_results=5', 'GET'],
		['list_properties', {}, '/v1/properties', 'GET'],
		['find_daily_note', {}, '/v1/daily-note', 'GET'],
		['read_workspace', {}, '/v1/workspace', 'GET'],
		['open_note', { path: 'Beta.md' }, '/v1/workspace/open', 'POST'],
		['search_semantic', { query: 'x' }, '/v1/search/semantic', 'POST'],
		['plan_changes', { path: 'Beta.md', expected_revision: 'old', operation: { type: 'delete_file' } }, '/v1/changes/plan', 'POST'],
		['apply_changes', { change_id: 'chg_none', idempotency_key: 'k' }, '/v1/changes/apply', 'POST'],
		['undo_changes', { change_id: 'chg_none', idempotency_key: 'k' }, '/v1/changes/undo', 'POST'],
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

describe('changing a note', () => {
	type Call = Awaited<ReturnType<Awaited<ReturnType<typeof setUp>>['connect']>>['call'];
	const append = (content: string) => ({ type: 'append_to_section', content });

	/** Read, then plan on what was read. */
	const planned = async (call: Call, session: string, content: string): Promise<string> => {
		const note = await call('read_note', { session, path: 'Plan A.md' });
		const plan = await call('plan_changes', {
			session, path: 'Plan A.md', expected_revision: note.data['revision'], operation: append(content),
		});
		expect(plan.ok).toBe(true);
		return String(plan.data['change_id']);
	};
	const apply = (call: Call, session: string, change_id: string) =>
		call('apply_changes', { session, change_id, idempotency_key: change_id });

	it('reads, plans, applies, and undoes, as the session that asked', async () => {
		const { store, changes, connect } = await setUp();
		const { call, open } = await connect();
		const session = await open('lead');

		const change_id = await planned(call, session, 'Added.');
		expect(changes.text('Plan A.md')).toBe(PLAN_A);

		expect((await apply(call, session, change_id)).data).toMatchObject({ change_id, path: 'Plan A.md' });
		expect(changes.text('Plan A.md')).toBe(`${PLAN_A}\nAdded.`);

		const undone = await call('undo_changes', { session, change_id, idempotency_key: `undo ${change_id}` });
		expect(undone.data).toMatchObject({ undoes: change_id });
		expect(changes.text('Plan A.md')).toBe(PLAN_A);
		expect(store.sessions()).toMatchObject([{ id: session, writes: 2, lastNote: 'Plan A.md' }]);
	});

	it('changes a note in one step after reading one section', async () => {
		const { changes, connect } = await setUp();
		const { call, open } = await connect();
		const session = await open();
		const { data } = await call('read_note', { session, path: 'Plan A.md', section: 'Plan' });
		const done = await call('change_note', { session, path: 'Plan A.md', expected_revision: data['revision'], operation: append('Added.') });
		expect(done.data).toMatchObject({ operation: 'append_to_section', previous_revision: data['revision'] });
		expect(changes.text('Plan A.md')).toBe(`${PLAN_A}\nAdded.`);
	});

	it('loses no update when two agents plan on one revision', async () => {
		const { changes, connect } = await setUp();
		const { call, open } = await connect();
		const [one, two] = [await open('one'), await open('two')];
		const [first, second] = [await planned(call, one, 'From one.'), await planned(call, two, 'From two.')];

		const answers = await Promise.all([apply(call, one, first), apply(call, two, second)]);
		const refused = answers.filter(({ ok }) => !ok);
		expect(refused).toMatchObject([{ error: { code: 'REVISION_CONFLICT', recovery: { tool: 'read_note' } } }]);

		const [session, line] = answers[0].ok ? [two, 'From two.'] : [one, 'From one.'];
		expect((await apply(call, session, await planned(call, session, line))).ok).toBe(true);
		expect(changes.text('Plan A.md')?.split('\n').slice(-2).sort()).toEqual(['From one.', 'From two.']);
	});

	it('gives the first answer again when an apply is repeated', async () => {
		const { changes, connect } = await setUp();
		const { call, open } = await connect();
		const session = await open();
		const change_id = await planned(call, session, 'Once.');
		const [first, again] = [await apply(call, session, change_id), await apply(call, session, change_id)];
		expect(again.data).toEqual(first.data);
		expect([first.meta['warnings'], again.meta['warnings']]).toEqual([[], [expect.stringContaining('already done')]]);
		expect(changes.text('Plan A.md')?.match(/Once\./g)).toHaveLength(1);
	});

	it('lets a reader plan, but not apply or undo', async () => {
		const { changes, connect } = await setUp({ rest: true, mcp: true }, ['changes'], 'reader');
		const { call, open } = await connect();
		const session = await open();
		const change_id = await planned(call, session, 'No.');
		expect((await apply(call, session, change_id)).error.code).toBe('PERMISSION_DENIED');
		expect((await call('undo_changes', { session, change_id, idempotency_key: 'k' })).error.code).toBe('PERMISSION_DENIED');
		expect(changes.text('Plan A.md')).toBe(PLAN_A);
	});

	it('is refused by name while the feature is off', async () => {
		const { connect } = await setUp({ rest: true, mcp: true }, []);
		const { call, open } = await connect();
		const session = await open();
		const byId = { session, change_id: 'chg_1', idempotency_key: 'k' };
		const refused = [
			await call('plan_changes', { session, path: 'Beta.md', expected_revision: 'old', operation: append('x') }),
			await call('apply_changes', byId),
			await call('undo_changes', byId),
		];
		expect(refused.map(({ error }) => error.code)).toEqual(['FEATURE_DISABLED', 'FEATURE_DISABLED', 'FEATURE_DISABLED']);
	});

	it('points an undo of an unknown change at no tool an agent lacks', async () => {
		const { connect } = await setUp();
		const { tools, call, open } = await connect();
		const { error } = await call('undo_changes', { session: await open(), change_id: 'chg_none', idempotency_key: 'k' });
		expect(error).toMatchObject({
			code: 'INVALID_ARGUMENT',
			recovery: { action: 'correct_request_parameters', parameters: { field: 'change_id' } },
		});
		const listed = tools.map(({ name }) => name);
		const named = JSON.stringify(error).match(/\b(?:open|read|search|query|plan|apply|undo)_[a-z_]+/g) ?? [];
		expect(named.filter((name) => !listed.includes(name))).toEqual([]);
	});

	it('tells the log, not the console, what the MCP library complains about', async () => {
		const { log, post } = await setUp();
		log.debug.mockClear();
		// The header claims the newest protocol, and the body does not.
		await post({ 'mcp-protocol-version': '2026-07-28' }, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
		expect(log.debug).toHaveBeenCalledWith('from the MCP library', {}, expect.any(Error));
		expect(log.error).not.toHaveBeenCalled();
	});

	it('records a call with wrong arguments, under the agent that made it', async () => {
		const { connect, journal } = await setUp();
		const { call, open } = await connect();
		const session = await open();
		const refused = await call('search_text', { session, query: 'x', max_results: 0 });
		expect(refused.error.code).toBe('INVALID_ARGUMENT');
		expect(journal.query({ operation: 'request_rejected', limit: 10 }).entries).toMatchObject([
			{ code: 'INVALID_ARGUMENT', actor: { actorId: session }, detail: { operation_id: 'search_text', transport: 'mcp', request_id: refused.meta['request_id'] } },
		]);
	});

	it('names a field that does not exist, instead of ignoring it', async () => {
		const { connect } = await setUp();
		const { tools, call, open } = await connect();
		expect(tools.every(({ inputSchema }) => inputSchema['additionalProperties'] === false)).toBe(true);
		const session = await open();
		for (const [name, args] of [['read_note', { path: 'Beta.md', limit: 5 }], ['search_text', { query: 'x', limit: 5 }]] as const) {
			const { error } = await call(name, { session, ...args });
			expect(error).toMatchObject({ code: 'INVALID_ARGUMENT', message: 'Not a field of this request: limit.' });
		}
	});

	it('takes a long note text, but holds other tools to the smaller limit', async () => {
		const { connect } = await setUp();
		const { call, open } = await connect();
		const session = await open();
		await planned(call, session, 'x'.repeat(MAX_REQUEST_BODY_BYTES * 2));
		const search = await call('search_text', { session, query: 'x'.repeat(MAX_REQUEST_BODY_BYTES) });
		expect(search.error.code).toBe('FILE_TOO_LARGE');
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
		expect((await post({}, JSON.stringify('x'.repeat(MAX_CHANGE_BODY_BYTES)))).status).toBe(413);
	});

	it.each(['GET', 'DELETE'])('answers %s with 405', async (method) => {
		const { mcp, role } = await setUp();
		const headers = { host: '127.0.0.1', authorization: `Bearer ${role.token}` };
		expect((await mcp.fetch(new Request(URL_, { method, headers }))).status).toBe(405);
	});
});
