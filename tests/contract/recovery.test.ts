/**
 * Where an agent ends up that does exactly what a refusal says, and nothing else: its work is done, or a person has to
 * act. One row for every action that names a tool. What the others say is checked below.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { RoleCredential } from '../../src/core/auth/credentials.js';
import type { FeatureId } from '../../src/toggles.js';
import { PLAN_A, setUp, type Envelope } from '../support/mcp-harness.js';

const NOTE = 'Plan A.md';
const ADD = { type: 'append_to_section', content: 'A line.' };
const CREATE = { path: 'New.md', expected_revision: null, operation: { type: 'create_file', content: 'new' } };

const start = async (as: RoleCredential['role'] = 'writer', features: readonly FeatureId[] = ['changes']) => {
	const set = await setUp(undefined, features, as);
	const { call } = await set.connect();
	const open = async (args: Record<string, unknown>): Promise<string> => String((await call('open_session', args)).data['credential_id']);
	/** The next call, as the refusal has it. Only an agent that is told to open a session leaves its own out. */
	const follow = async ({ error }: Envelope, session: string, before: Record<string, unknown> = {}): Promise<Envelope> => {
		const { action, tool, parameters } = error.recovery ?? {};
		expect(tool, error.code).toBeDefined();
		return call(String(tool), { ...(action === 'open_session' ? {} : { session }), ...(action === 'send_again_with' ? before : {}), ...parameters });
	};
	return { ...set, call, open, follow };
};
type Started = Awaited<ReturnType<typeof start>>;

const planned = async ({ call }: Started, session: string): Promise<string> => {
	const { data } = await call('read_note', { session, path: NOTE });
	const plan = await call('plan_changes', { session, path: NOTE, expected_revision: data['revision'], operation: ADD });
	return String(plan.data['change_id']);
};

/** For each action and its tool: cause the refusal, do what it says, and expect to be out. */
const ROWS: Readonly<Record<string, () => Promise<void>>> = {
	'open_session: open_session': async () => {
		const at = await start();
		const session = await at.open({});
		at.store.end(session);
		expect((await at.follow(await at.call('read_note', { session, path: NOTE }), session)).ok).toBe(true);
	},
	'search_metadata: search_metadata': async () => {
		const at = await start();
		const session = await at.open({});
		const found = await at.follow(await at.call('read_note', { session, path: `Old/${NOTE}` }), session);
		expect(found.data['results'] ?? found.data['items']).toMatchObject([{ path: NOTE }]);
	},
	'list_folder: list_folder': async () => {
		const at = await start();
		const session = await at.open({});
		expect((await at.follow(await at.call('list_folder', { session, path: 'No' }), session)).ok).toBe(true);
	},
	'send_again_with: change_note': async () => {
		const at = await start();
		const session = await at.open({});
		const change = { path: NOTE, expected_revision: 'sha256:old', operation: ADD };
		expect((await at.follow(await at.call('change_note', { session, ...change }), session, change)).ok).toBe(true);
		expect(at.changes.text(NOTE)).toBe(`${PLAN_A}\nA line.`);
	},
	'read_latest: read_note': async () => {
		const at = await start();
		const session = await at.open({});
		const taken = await at.call('change_note', { session, ...CREATE, path: NOTE });
		expect((await at.follow(taken, session)).data['content']).toBe(PLAN_A);

		// A plan that was applied and undone: somebody did not want it, so look first.
		const change_id = await planned(at, session);
		await at.call('apply_changes', { session, change_id, idempotency_key: 'a' });
		await at.call('undo_changes', { session, change_id, idempotency_key: 'u' });
		const gone = await at.call('apply_changes', { session, change_id, idempotency_key: 'b' });
		expect(gone.error).toMatchObject({ code: 'PLAN_EXPIRED', recovery: { action: 'read_latest' } });
		expect((await at.follow(gone, session)).data['content']).toBe(PLAN_A);
	},
	// Over HTTP, for a path that is not served. It names a tool that takes anything.
	'read_capabilities: read_capabilities': async () => {
		const at = await start();
		expect((await at.call('read_capabilities', {})).ok).toBe(true);
	},
};

describe('a refusal that names a tool', () => {
	it('has a row here, for every action there is', () => {
		const source = readdirSync('src', { recursive: true, encoding: 'utf8' })
			.filter((name) => name.endsWith('.ts'))
			.map((name) => readFileSync(join('src', name), 'utf8'))
			.join('\n');
		const pairs = [...source.matchAll(/action: '(\w+)',\s*tool: '(\w+)'/g)].map(([, action, tool]) => `${String(action)}: ${String(tool)}`);
		expect([...new Set(pairs)].sort()).toEqual(Object.keys(ROWS).sort());
		// One that is put together from variables would not be found above.
		expect(source.match(/^\s*(?:\.\.\..*)?tool(?:: (?!'|string)\w+)?,$/gm) ?? []).toEqual([]);
	});

	it.each(Object.entries(ROWS))('%s', async (_, follows) => follows());
});

describe('a session that may not change notes', () => {
	it.each(['writer', 'lead'] as const)('gets out by doing what it is told, as a %s', async (as) => {
		const at = await start(as);
		const session = await at.open({ rights: 'read' });
		const refused = await at.call('change_note', { session, ...CREATE });
		expect(refused.error.recovery?.action).toBe('open_session');
		// Asked for with its own session it is refused, and the refusal says to leave that out.
		const again = await at.call('open_session', { session, name: 'x', rights: 'write' });
		expect(again.error.message).toMatch(/without (?:passing )?this (?:session|one)/);

		const opened = await at.follow(again, session);
		expect(opened.data).toMatchObject({ waiting_for_user: as === 'lead', opened_by: null });
		const mine = String(opened.data['credential_id']);
		if (as === 'lead') {
			expect((await at.call('change_note', { session: mine, ...CREATE })).error.recovery?.action).toBe('ask_user_to_allow_changes');
			at.store.decide(mine, true);
		}
		expect((await at.call('change_note', { session: mine, ...CREATE })).ok).toBe(true);
	});

	it('gets out of a folder it chose itself', async () => {
		const at = await start();
		const session = await at.open({ rights: 'write', folder: 'X' });
		const opened = await at.follow(await at.call('change_note', { session, ...CREATE }), session);
		expect((await at.call('change_note', { session: opened.data['credential_id'], ...CREATE })).ok).toBe(true);
	});
});

describe('a refusal that only a person can end', () => {
	it('says so, and names no tool', async () => {
		const off = await start('writer', []);
		const session = await off.open({});
		for (const [tool, args] of [['change_note', CREATE], ['search_semantic', { query: 'plan' }]] as const) {
			const { error } = await off.call(tool, { session, ...args });
			expect(error).toMatchObject({ code: 'FEATURE_DISABLED', recovery: { action: 'enable_feature' } });
			expect(error.recovery).not.toHaveProperty('tool');
			expect(error.message).toMatch(/Only the user can/);
		}

		const missing = await start('writer', ['search']);
		const { error } = await missing.call('search_semantic', { session: await missing.open({}), query: 'plan' });
		expect(error.code).toBe('INTEGRATION_UNAVAILABLE');
		expect(error.message).toMatch(/Smart Connections 4\.7\.2 or newer \(https:\/\/community\.obsidian\.md\/plugins\/smart-connections\)\. Only the user can/);

		const reader = await start('reader');
		const held = await reader.call('change_note', { session: await reader.open({}), ...CREATE });
		expect(held.error).toMatchObject({ code: 'PERMISSION_DENIED', recovery: { action: 'mint_credential' } });
		expect(held.error.message).toMatch(/Ask the user/);
	});
});

describe('a refusal that the agent corrects itself', () => {
	it.each<[string, Record<string, unknown>, string]>([
		['open_session', { name: 'x', rights: 'write', folder: '../x' }, 'folder'],
		['read_note', { path: '../x' }, 'path'],
		['change_note', { ...CREATE, path: 'New.txt' }, 'path'],
		['change_note', { path: NOTE, expected_revision: 'sha256:x', operation: { type: 'move_file', to_path: '../x.md' } }, 'operation.to_path'],
		['search_semantic', { related_to: '../x' }, 'related_to'],
	])('%s names the field with the bad path, and no path of ours', async (tool, args, field) => {
		const at = await start();
		const { error } = await at.call(tool, { ...(tool === 'open_session' ? {} : { session: await at.open({}) }), ...args });
		expect(error.recovery).toEqual({ action: 'retry_with_vault_relative_path', parameters: { field } });
	});

	it('plans again when a plan is not there any more', async () => {
		const at = await start();
		const session = await at.open({});
		const { error } = await at.call('apply_changes', { session, change_id: 'chg_none', idempotency_key: 'a' });
		expect(error.recovery).toEqual({ action: 'plan_again' });
	});
});

describe('a call with several mistakes', () => {
	const HUGE = 99_999_999;
	it.each<[string, Record<string, unknown>, readonly string[]]>([
		['read_note', { path: '../x', include: 'bad', max_response_bytes: HUGE }, ['max_response_bytes', 'include', 'path']],
		['read_note_links', { path: '../x', direction: 'bad', max_response_bytes: HUGE }, ['max_response_bytes', 'direction', 'path']],
		['read_context', { path: '../x', purpose: ' ', include: ['content'], max_response_bytes: HUGE }, ['path', 'purpose', 'max_response_bytes']],
		['search_text', { query: ' ', max_response_bytes: HUGE }, ['query', 'max_response_bytes']],
		['search_metadata', { name: ' ', max_response_bytes: HUGE }, ['max_response_bytes', 'name']],
		['search_semantic', { related_to: '../x', path_prefix: '../y', max_response_bytes: HUGE }, ['max_response_bytes', 'related_to', 'path_prefix']],
		['plan_changes', { path: '../x', expected_revision: 'r', operation: { type: 'move_file', to_path: '/y.md' }, max_response_bytes: HUGE }, ['max_response_bytes', 'path', 'operation.to_path']],
		['change_note', { path: 'x.txt', expected_revision: null, operation: { type: 'move_file', to_path: 'y.txt' } }, ['path', 'operation.to_path', 'expected_revision']],
	])('%s names them all at once', async (tool, args, fields) => {
		const at = await start();
		const { error } = await at.call(tool, { session: await at.open({}), ...args });
		expect(error).toMatchObject({ code: 'INVALID_ARGUMENT', recovery: { action: 'correct_request_parameters', parameters: { fields } } });
		for (const field of fields) {
			expect(error.message).toContain(`${field}: `);
		}
	});
});
