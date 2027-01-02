/** The MCP adapter: what an agent sees through `/mcp`. */

import { describe, expect, it } from 'vitest';

import { breakingToolChanges, renderMcpTools } from '../../src/contract/mcp-tools.js';
import { MAX_CHANGE_BODY_BYTES, MAX_REQUEST_BODY_BYTES } from '../../src/core/limits.js';
import { ApiError } from '../../src/errors.js';
import { FEATURE_IDS, type FeatureId } from '../../src/toggles.js';
import { defaultSearchRuntime } from './fixtures.js';
import { MCP_URL, PLAN_A, setUp, type Envelope } from '../support/mcp-harness.js';

const WRITER_TOOLS = ['change_note', 'plan_changes', 'apply_changes', 'undo_changes'];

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

	it('are refused identically when malformed, unknown, ended, or another role\'s', async () => {
		const { store, journal, role, connect } = await setUp();
		const { call, open } = await connect();
		const ended = await open();
		store.end(ended);
		const other = await store.createRole({ label: 'other', role: 'reader', neverExpires: false });
		const foreign = store.open(other.credential.id, null).session.id;

		const errors = [];
		for (const session of ['x\ny', 'sess_00', ended, foreign, 7]) {
			errors.push((await call('read_note', { session, path: 'Beta.md' })).error);
		}
		expect(errors[0]).toMatchObject({ code: 'AUTH_REQUIRED', recovery: { action: 'open_session', tool: 'open_session' } });
		expect(JSON.stringify(errors[0])).not.toContain('/v1/');
		for (const error of errors) {
			expect(error).toEqual(errors[0]);
		}
		const [entry] = journal.query({ limit: 1 }).entries;
		expect(entry).toMatchObject({ actor: { actorId: role.credential.id }, detail: { transport: 'mcp', operation_id: 'read_note' } });
	});

	it('are said to be over by read_capabilities, which then describes nobody', async () => {
		const { store, connect } = await setUp({ rest: true, mcp: true }, ['changes'], 'lead');
		const { call, open } = await connect();
		const ended = await open();
		store.end(ended);
		const other = await store.createRole({ label: 'other', role: 'reader', neverExpires: false });
		const foreign = store.open(other.credential.id, null).session.id;

		for (const session of ['x\ny', 'sess_00', ended, foreign, 7]) {
			const answer = await call('read_capabilities', { session });
			expect(answer.ok).toBe(true);
			expect(answer.data).not.toHaveProperty('caller');
			expect(answer.meta['warnings']).toEqual([expect.stringMatching(/not live.*open_session/)]);
		}

		const live = await open();
		const answer = await call('read_capabilities', { session: live });
		expect(answer.data['caller']).toMatchObject({ credential_id: live, tier: 'session' });
		expect(answer.meta['warnings']).toEqual([]);
		const without = await call('read_capabilities');
		expect(without.data['caller']).toMatchObject({ tier: 'scoped' });
		expect(without.meta['warnings']).toEqual([]);
	});

	it('are opened by the first call, which names them', async () => {
		const { store, journal, connect } = await setUp();
		const { call } = await connect();
		const first = await call('read_note', { path: 'Beta.md' });
		const [{ id } = { id: '' }] = store.sessions();
		expect(first).toMatchObject({ ok: true, meta: { warnings: [expect.stringContaining(id)] } });
		expect(journal.query({ operation: 'session_opened', limit: 5 }).entries).toMatchObject([{ actor: { actorId: id } }]);

		const second = await call('read_note', { session: id, path: 'Beta.md' });
		expect(second.meta['warnings']).toEqual([]);
		expect(store.sessions()).toMatchObject([{ id, reads: 2 }]);
	});

	it('stay few when an agent never names its own, and leave room for others', async () => {
		const { store, connect } = await setUp();
		const { call, open } = await connect();
		for (let count = 0; count < 8; count += 1) {
			expect((await call('read_note', { path: 'Beta.md' })).meta['warnings']).toContainEqual(expect.stringContaining('Your session is'));
		}
		expect(store.sessions()).toHaveLength(5);
		expect(await open('lead')).toMatch(/^sess_/);
	});

	it('are there for twenty short agents in a row', async () => {
		const { store, connect } = await setUp();
		const { call } = await connect();
		for (let agent = 0; agent < 20; agent += 1) {
			const known = new Set(store.sessions().map(({ id }) => id));
			await call('read_note', { path: 'Beta.md' });
			const session = store.sessions().find(({ id }) => !known.has(id))?.id;
			expect((await call('read_note', { session, path: 'Beta.md' })).ok).toBe(true);
		}
		expect(store.sessions()).toHaveLength(20);
	});

	it('end with the role credential', async () => {
		const { store, role, connect, post } = await setUp();
		await (await connect()).open();
		await store.revokeRole(role.credential.id);
		expect((await post()).status).toBe(401);
		expect(store.sessions()).toEqual([]);
	});
});

describe('an orchestrator and its subagents, over one connection', () => {
	const NOTE = 'Plan A.md';
	const start = async () => {
		const set = await setUp({ rest: true, mcp: true }, ['changes', 'delete'], 'lead');
		const { call } = await set.connect();
		const revision = async (path: string) => (await call('read_note', { path })).data['revision'];
		const add = async (session: string | undefined, path = NOTE) =>
			call('change_note', {
				...(session === undefined ? {} : { session }), path, expected_revision: await revision(path),
				operation: { type: 'append_to_section', content: `From ${String(session)}.` },
			});
		const openFor = async (args: Record<string, unknown>) => call('open_session', args);
		const lead = String((await openFor({ name: 'lead', rights: 'write' })).data['credential_id']);
		return { ...set, call, add, openFor, lead };
	};

	it('changes nothing before the user agrees, and then only within the rights each one got', async () => {
		const { store, changes, add, openFor, lead, call } = await start();
		expect((await add(lead)).error).toMatchObject({ code: 'PERMISSION_DENIED', retryable: false, recovery: { action: 'ask_user_to_allow_changes' } });
		store.decide(lead, true);

		const reads = String((await openFor({ session: lead, name: 'research' })).data['credential_id']);
		const inX = await openFor({ session: lead, name: 'writer', rights: 'write', folder: 'X' });
		expect(inX.data).toMatchObject({ folder: 'X', waiting_for_user: false });
		const writes = String(inX.data['credential_id']);

		expect((await add(lead)).ok).toBe(true);
		expect((await add(reads)).error).toMatchObject({ code: 'PERMISSION_DENIED', recovery: { action: 'report_to_opener' } });
		expect((await add(writes)).error).toMatchObject({ code: 'PERMISSION_DENIED', recovery: { action: 'report_to_opener', parameters: { folder: 'X' } } });
		const made = await call('change_note', { session: writes, path: 'X/New.md', expected_revision: null, operation: { type: 'create_file', content: 'new' } });
		expect(made.ok).toBe(true);
		// Undoing a creation deletes, which is never passed on.
		expect((await call('undo_changes', { session: writes, change_id: made.data['change_id'], idempotency_key: 'k' })).error.code).toBe('PERMISSION_DENIED');
		expect(changes.text('X/New.md')).toBe('new');
	});

	it('gives nothing to a subagent that leaves its session out, however often it tries', async () => {
		const { store, changes, add, lead } = await start();
		store.decide(lead, true);
		const before = changes.text(NOTE);
		for (let tries = 0; tries < 8; tries += 1) {
			expect((await add(undefined)).error).toMatchObject({ code: 'PERMISSION_DENIED', recovery: { action: 'open_session' } });
		}
		expect(changes.text(NOTE)).toBe(before);
	});

	it('refuses an orchestrator whose session has ended, instead of opening one outside its team', async () => {
		const { store, openFor, lead } = await start();
		store.decide(lead, true);
		const helper = String((await openFor({ session: lead })).data['credential_id']);
		store.end(lead);
		const count = store.sessions().length;
		for (const session of [lead, helper, 'sess_00', 'lead', 7, null]) {
			expect((await openFor({ session, rights: 'read' })).error).toMatchObject({ code: 'AUTH_REQUIRED', recovery: { action: 'open_session' } });
		}
		expect(store.sessions()).toHaveLength(count);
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

	it('takes a session wherever one is used, and never insists on it', async () => {
		const { tools } = await (await setUp()).connect();
		const inputOf = (name: string) => tools.find((tool) => tool.name === name)?.inputSchema;
		expect(inputOf('read_capabilities')?.required ?? []).toEqual([]);
		expect(inputOf('read_note')?.required).toEqual(['path']);
		expect(inputOf('read_note')?.properties).toHaveProperty('session');
		for (const { name, inputSchema } of tools) {
			expect(inputSchema.required ?? [], name).not.toContain('session');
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

describe('the tools a role sees', () => {
	it('leaves out the ones that change notes for a reader, and still refuses them by name', async () => {
		const { connect } = await setUp({ rest: true, mcp: true }, ['changes'], 'reader');
		const { tools, call } = await connect();
		const all = (await (await setUp()).connect()).tools.map(({ name }) => name);
		expect(all.filter((name) => !tools.some((tool) => tool.name === name))).toEqual(WRITER_TOOLS);
		const { error } = await call('change_note', { path: 'Beta.md', expected_revision: 'x', operation: { type: 'move_file', to_path: 'C.md' } });
		expect(error.code).toBe('PERMISSION_DENIED');
	});

	it.each(['reader', 'writer'] as const)('never sends a %s to a tool that is not in its list', async (as) => {
		const every = (JSON.parse(renderMcpTools()) as { name: string }[]).map(({ name }) => name);
		// The operations of change_note, which an agent without that tool cannot use either.
		const operations = ['create_file', 'create_from_template', 'replace_text', 'edit_note', 'move_file', 'delete_file'];
		const { tools } = await (await setUp(undefined, ['changes', 'templates', 'dataview'], as)).connect();
		const listed = JSON.stringify(tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })));
		const missing = [...every.filter((name) => !tools.some((tool) => tool.name === name)), ...(as === 'reader' ? operations : [])];
		expect(missing.filter((name) => listed.includes(name))).toEqual([]);
		expect(listed.includes('create it at that path with create_file')).toBe(as === 'writer');
	});

	it('says the most bytes one call can ask for, and that is the real limit', async () => {
		const { tools, call } = await (await setUp()).connect();
		const limited = tools.flatMap(({ inputSchema }) => (inputSchema.properties?.['max_response_bytes'] as { description: string } | undefined) ?? []);
		const shared = limited.filter(({ description }) => description.startsWith('Content bytes'));
		expect(shared).toHaveLength(9);
		const most = Number(/at most (\d+)\.$/.exec(shared[0]?.description ?? '')?.[1]);
		expect((await call('read_note', { path: 'Beta.md', max_response_bytes: most })).ok).toBe(true);
		expect((await call('read_note', { path: 'Beta.md', max_response_bytes: most + 1 })).ok).toBe(false);
	});

	it('costs an agent under 20 KB, and under 22 KB with every optional feature', async () => {
		const sizeOf = (tools: readonly { name: string; description?: string | undefined; inputSchema: unknown }[]) =>
			JSON.stringify(tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))).length;
		// The harness has no optional feature on, and the committed contract has them all.
		const { tools } = await (await setUp()).connect();
		expect(sizeOf(tools)).toBeLessThan(20_000);
		expect(sizeOf(JSON.parse(renderMcpTools()) as typeof tools)).toBeLessThan(22_000);
	});
});

describe('the tools of optional features', () => {
	const WITHOUT: readonly FeatureId[] = ['context', 'changes', 'delete'];
	const WITH: readonly FeatureId[] = [...WITHOUT, 'templates', 'dataview'];

	it('name no operation of a feature that is off', async () => {
		const listed = async (features: readonly FeatureId[]) =>
			JSON.stringify((await (await setUp({ rest: true, mcp: true }, features)).connect()).tools);
		expect(await listed(WITHOUT)).not.toMatch(/create_from_template|CreateFromTemplate/);
		expect(await listed(WITH)).toContain('create_from_template');
	});

	it('list the Dataview tool only while its feature is on', async () => {
		const names = async (features: readonly FeatureId[]) =>
			(await (await setUp({ rest: true, mcp: true }, features)).connect()).tools.map(({ name }) => name);
		expect(await names(WITHOUT)).not.toContain('query_dataview');
		expect((await names(WITH)).filter((name) => name === 'query_dataview')).toHaveLength(1);
	});

	it('follow a switch while a client is connected, which the call answers by name', async () => {
		const features = [...WITH];
		const { client, tools, call, open } = await (await setUp({ rest: true, mcp: true }, features)).connect();
		const session = await open();
		features.splice(features.indexOf('templates'), 1);
		expect((await client.listTools()).tools).not.toEqual(tools);
		const refused = await call('change_note', {
			session, path: 'New.md', expected_revision: null, operation: { type: 'create_from_template', template: 'T.md' },
		});
		expect(refused.error.code).toBe('FEATURE_DISABLED');
	});

	it.each([
		['writer', 'off', WITHOUT],
		['writer', 'on', WITH],
		['reader', 'off', WITHOUT],
		['reader', 'on', WITH],
	] as const)('describe no tool that a %s is not shown, with them %s', async (role, _, features) => {
		const { tools } = await (await setUp({ rest: true, mcp: true }, features, role)).connect();
		const every = (JSON.parse(renderMcpTools()) as { name: string }[]).map(({ name }) => name);
		const listed = tools.map(({ name }) => name);
		const unlisted = tools.flatMap((tool) => {
			const said: string[] = [];
			JSON.stringify(tool, (key, value: unknown) => {
				if (key === 'description' && typeof value === 'string') {
					said.push(value);
				}
				return value;
			});
			return every
				.filter((name) => !listed.includes(name) && new RegExp(`\\b${name}\\b`).test(said.join(' ')))
				.map((name) => `${tool.name}: ${name}`);
		});
		expect(unlisted).toEqual([]);
	});
});

describe('a call that is repeated', () => {
	const warned = ({ meta }: Envelope): boolean => JSON.stringify(meta['warnings']).includes('exactly this');

	it('gets a warning the third time the answer is the same, and starts over when it is not', async () => {
		const { changes, connect } = await setUp();
		const { call, open } = await connect();
		const session = await open();
		const ask = async () => warned(await call('read_note', { session, path: 'Beta.md' }));
		expect([await ask(), await ask(), await ask(), await ask()]).toEqual([false, false, true, true]);
		await changes.writer.edit('Beta.md', () => '# Beta, later');
		expect([await ask(), await ask(), await ask()]).toEqual([false, false, true]);
	});

	it('is noticed when it is refused too, and never between two agents', async () => {
		const { connect } = await setUp();
		const { call, open } = await connect();
		const [one, two] = [await open(), await open()];
		const ask = async (session: string) => warned(await call('read_note', { session, path: 'None.md' }));
		expect([await ask(one), await ask(two), await ask(one), await ask(two), await ask(one)]).toEqual([false, false, false, false, true]);
	});

	it('is noticed when the refusal names another waiting time each time', async () => {
		let wait = 0;
		const admit = () => {
			wait += 7;
			return Promise.reject(new ApiError('RATE_LIMITED', 'Later.', { retryable: true, recovery: { action: 'retry_after_delay', parameters: { retry_after_ms: wait } } }));
		};
		const { connect } = await setUp(undefined, undefined, undefined, undefined, { search: { ...defaultSearchRuntime(), admit } });
		const { call, open } = await connect();
		const session = await open();
		const ask = async () => warned(await call('read_note', { session, path: 'Beta.md' }));
		expect([await ask(), await ask(), await ask()]).toEqual([false, false, true]);
		expect(wait).toBe(21);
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
		['search_metadata', { name: 'plan' }, '/v1/search/metadata', 'POST'],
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
		['query_dataview', { query: 'TASK FROM #x' }, '/v1/search/dataview', 'POST'],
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

	it('names a next step after a conflict that the tool takes as it is', async () => {
		const { changes, connect } = await setUp();
		const { call, open } = await connect();
		const session = await open();
		const body = { session, path: 'Plan A.md', expected_revision: 'sha256:old' };
		const section = { ...body, operation: { type: 'replace_section', heading: ['Plan'], content: 'x' } };
		const read = (await call('change_note', section)).error.recovery;
		expect((await call(read?.tool ?? '', { session, ...read?.parameters })).data).toMatchObject({ path: 'Plan A.md', content: PLAN_A });

		const added = { ...body, operation: append('Added.') };
		const again = (await call('change_note', added)).error.recovery;
		expect((await call(again?.tool ?? '', { ...added, ...again?.parameters })).ok).toBe(true);
		expect(changes.text('Plan A.md')).toBe(`${PLAN_A}\nAdded.`);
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
		const { tools } = await (await setUp({ rest: true, mcp: true }, FEATURE_IDS)).connect();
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
		expect((await mcp.fetch(new Request(MCP_URL, { method, headers }))).status).toBe(405);
	});
});
