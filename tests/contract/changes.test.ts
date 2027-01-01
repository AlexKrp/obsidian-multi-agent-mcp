/** Plan, apply, and undo over HTTP: what docs/internal/write-model.md promises an agent. */

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Scope } from '../../src/core/auth/scopes.js';
import { ROLE_SCOPES } from '../../src/core/auth/credentials.js';
import { OPERATION_SCOPES } from '../../src/core/changes/operations.js';
import { PLAN_LIFETIME_MS } from '../../src/core/changes/service.js';
import { NO_DEPENDENCIES } from '../../src/core/dependencies.js';
import { MAX_CHANGE_BODY_BYTES, MAX_REQUEST_BODY_BYTES } from '../../src/core/limits.js';
import { revisionOf } from '../../src/core/vault/revision.js';
import type { TemplatePort } from '../../src/core/vault/ports.js';
import type { FeatureId } from '../../src/toggles.js';
import type { MockFileFixture } from '../mocks/obsidian.js';
import { caller, openChanges, type Changes } from '../support/changes-harness.js';
import type { Operation } from '../../src/core/changes/operations.js';
import { appWithMockVault, portsOver, readFailure, readSuccess } from './fixtures.js';

const TEXT = '# Alpha\none\n\n## Tasks\n- a\n';
const ALPHA: MockFileFixture = { path: 'Alpha.md', content: TEXT };

interface Plan {
	readonly change_id: string;
	readonly diff: string | null;
	readonly previous_revision: string | null;
	readonly new_revision: string | null;
	readonly required_scopes: readonly string[];
	readonly to_path: string | null;
}
interface Applied extends Pick<Plan, 'change_id' | 'previous_revision' | 'new_revision' | 'to_path'> {
	readonly operation: string;
	readonly path: string;
	readonly undoes: string | null;
}

interface Options {
	readonly files?: readonly MockFileFixture[];
	readonly features?: readonly FeatureId[];
	readonly changes?: Changes;
}

async function setUp(options: Options = {}) {
	const changes = options.changes ?? (await openChanges({ files: options.files ?? [ALPHA] }));
	const scopes: { held: readonly Scope[] } = { held: ROLE_SCOPES.writer };
	const role = { id: 'cred_1' };
	const { app } = appWithMockVault({}, {
		vault: portsOver(changes.mock),
		journal: changes.journal,
		changes: changes.service,
		environment: { now: () => changes.clock.now, newRequestId: () => 'req_test' },
		features: { enabled: () => options.features ?? ['changes', 'delete'], dependencies: () => NO_DEPENDENCIES },
		auth: {
			identify: () =>
				Promise.resolve({
					credentialId: `sess_of_${role.id}`, parentId: role.id, label: 'team', tier: 'session',
					scopes: scopes.held, expiresAt: null, limit: null,
				}),
		},
	});
	const post = async (path: string, body: object): Promise<Response> =>
		app.request(path === '' ? '/v1/changes' : `/v1/changes/${path}`, {
			method: 'POST',
			headers: { authorization: 'Bearer aic_test', 'content-type': 'application/json' },
			body: JSON.stringify(body),
		});
	const revision = (path: string): string | null => {
		const text = changes.text(path);
		return text === null ? null : revisionOf(text.replace(/^\ufeff/, ''));
	};
	const planBody = (operation: object, path = 'Alpha.md') => ({ path, expected_revision: revision(path), operation });
	const plan = async (operation: object, path?: string) => (await readSuccess<Plan>(await post('plan', planBody(operation, path)))).data;
	const apply = (change_id: string, idempotency_key: string) => post('apply', { change_id, idempotency_key });
	const undo = (change_id: string, idempotency_key: string) => post('undo', { change_id, idempotency_key });
	const change = (body: object) => post('', body);
	return { changes, app, post, change, revision, planBody, plan, apply, undo, scopes, role };
}

afterEach(() => {
	vi.restoreAllMocks();
});

const APPEND = { type: 'append_to_section', heading: ['Alpha'], content: 'two' };

describe('one change, from plan to undo', () => {
	it('shows a diff, applies it, and puts the note back', async () => {
		const { changes, plan, apply, undo } = await setUp();
		const planned = await plan(APPEND);
		expect(planned).toMatchObject({ previous_revision: revisionOf(TEXT), required_scopes: ['vault:update'] });
		expect(planned.diff).toContain('+two');
		expect(changes.text('Alpha.md')).toBe(TEXT);

		const { data } = await readSuccess<Applied>(await apply(planned.change_id, 'k1'));
		expect(data).toMatchObject({ change_id: planned.change_id, new_revision: planned.new_revision, undoes: null });
		expect(changes.text('Alpha.md')).toBe('# Alpha\none\ntwo\n\n## Tasks\n- a\n');

		const undone = (await readSuccess<Applied>(await undo(planned.change_id, 'k2'))).data;
		expect(undone).toMatchObject({ operation: 'undo', undoes: planned.change_id, new_revision: revisionOf(TEXT) });
		expect(changes.text('Alpha.md')).toBe(TEXT);

		// An undo is a change, so it can be undone.
		await readSuccess(await undo(undone.change_id, 'k3'));
		expect(changes.text('Alpha.md')).toContain('two');
	});

	it('reports each change once in the audit, with who made it', async () => {
		const { changes, plan, apply } = await setUp();
		const { change_id } = await plan(APPEND);
		await apply(change_id, 'k1');
		expect(changes.journal.query({ limit: 10, path: 'Alpha.md' }).entries).toMatchObject([
			{ operation: 'write_applied', actor: { actorId: 'sess_of_cred_1', parentId: 'cred_1' }, detail: { change_id } },
		]);
	});

	it('leaves out a diff that does not fit, and says so', async () => {
		const { post, planBody } = await setUp();
		const body = await readSuccess<Plan>(
			await post('plan', { ...planBody({ ...APPEND, content: 'x'.repeat(5_000) }), max_response_bytes: 2_000 }),
		);
		expect(body.data.diff).toBeNull();
		expect(body.meta).toMatchObject({ truncated: true, omitted: [{ reason: 'max_bytes' }] });
		expect(body.meta.warnings[0]).toContain('The plan is good');
	});

	it('never sends a note back that the agent wrote or is deleting', async () => {
		const long = 'A line of the note.\n'.repeat(1_700);
		const { post, planBody } = await setUp({ files: [ALPHA, { path: 'Long.md', content: long }] });
		for (const [operation, path] of [[{ type: 'create_file', content: long }, 'New.md'], [{ type: 'delete_file' }, 'Long.md']] as const) {
			const answer = await post('plan', planBody(operation, path));
			expect((await answer.clone().text()).length).toBeLessThan(1_000);
			const body = await readSuccess<Plan & { additions: number; deletions: number }>(answer);
			expect(body.data.diff).toBeNull();
			expect(body.data.additions + body.data.deletions).toBeGreaterThanOrEqual(1_700);
			expect(body.meta.truncated).toBe(false);
		}
	});
});

describe('a stale revision', () => {
	it('is refused when planning, and the next step is to read', async () => {
		const { post, planBody } = await setUp();
		const body = await readFailure(
			await post('plan', { ...planBody(APPEND), expected_revision: revisionOf('old') }), 409, 'REVISION_CONFLICT',
		);
		expect(body.error.recovery).toEqual({ action: 'read_latest', tool: 'read_note', parameters: { path: 'Alpha.md' } });
	});

	it('is refused inside the write itself, when the note changes after every earlier check', async () => {
		const { changes, plan, apply, post, planBody } = await setUp();
		const { change_id } = await plan(APPEND);
		const process = changes.mock.vault.process.bind(changes.mock.vault);
		vi.spyOn(changes.mock.vault, 'process').mockImplementationOnce(async (file, change) => {
			await process(file, () => 'by hand');
			return process(file, change);
		});
		const body = await readFailure(await apply(change_id, 'k1'), 409, 'REVISION_CONFLICT');
		expect(body.error).toMatchObject({ retryable: false, recovery: { action: 'read_latest' } });
		expect(changes.text('Alpha.md')).toBe('by hand');

		// Read again, plan again, and the same key still works: a refused attempt did not use it up.
		const again = await readSuccess<Plan>(await post('plan', planBody({ type: 'append_to_section', content: 'two' })));
		await readSuccess(await apply(again.data.change_id, 'k1'));
		expect(changes.text('Alpha.md')).toBe('by hand\ntwo');
	});

	it('lets one of two plans on the same revision win', async () => {
		const { changes, plan, apply } = await setUp();
		const [one, two] = [await plan(APPEND), await plan({ ...APPEND, content: 'other' })];
		const answers = await Promise.all([apply(one.change_id, 'k1'), apply(two.change_id, 'k2')]);
		expect(answers.map(({ status }) => status)).toEqual([200, 409]);
		expect(changes.text('Alpha.md')).not.toContain('other');
	});

	it.each([
		['move_file', { type: 'move_file', to_path: 'Beta.md' }],
		['delete_file', { type: 'delete_file' }],
	])('stops %s when the note changes after the intent is stored', async (_name, operation) => {
		const { changes, plan, apply } = await setUp();
		const { change_id } = await plan(operation);
		const begin = changes.history.begin.bind(changes.history);
		vi.spyOn(changes.history, 'begin').mockImplementationOnce(async (...given) => {
			await begin(...given);
			const file = changes.mock.vault.getFileByPath('Alpha.md');
			if (file !== null) {
				await changes.mock.vault.process(file, () => 'by hand');
			}
		});
		await readFailure(await apply(change_id, 'k1'), 409, 'REVISION_CONFLICT');
		expect(changes.text('Alpha.md')).toBe('by hand');
	});

	it('refuses an undo after a later edit', async () => {
		const { changes, plan, apply, undo } = await setUp();
		const { change_id } = await plan(APPEND);
		await apply(change_id, 'k1');
		await apply((await plan({ ...APPEND, content: 'later' })).change_id, 'k2');
		const before = changes.text('Alpha.md');
		await readFailure(await undo(change_id, 'k3'), 409, 'REVISION_CONFLICT');
		expect(changes.text('Alpha.md')).toBe(before);
	});
});

describe('the idempotency key', () => {
	it('gives the first answer again, also to two requests at once', async () => {
		const { changes, plan, apply } = await setUp();
		const { change_id } = await plan(APPEND);
		const [first, second] = await Promise.all([apply(change_id, 'k1'), apply(change_id, 'k1')]);
		const [one, two] = [await readSuccess<Applied>(first), await readSuccess<Applied>(second)];
		expect(two.data).toEqual(one.data);
		expect([one.meta.warnings, two.meta.warnings].map((warnings) => warnings.length)).toEqual([0, 1]);
		expect(changes.text('Alpha.md')?.match(/two/g)).toHaveLength(1);
	});

	it('is refused for another change, and belongs to the role', async () => {
		const { plan, apply, role } = await setUp();
		await apply((await plan(APPEND)).change_id, 'k1');
		const other = await plan({ ...APPEND, content: 'three' });
		await readFailure(await apply(other.change_id, 'k1'), 400, 'INVALID_ARGUMENT');

		role.id = 'cred_2';
		// Another role sees neither the plan nor the key.
		await readFailure(await apply(other.change_id, 'k9'), 409, 'PLAN_EXPIRED');
		await readSuccess(await apply((await plan({ ...APPEND, content: 'four' })).change_id, 'k1'));
	});

	it('does not matter once a change is applied: another key gets the first answer, until an undo', async () => {
		const { changes, plan, apply, undo } = await setUp();
		const { change_id } = await plan(APPEND);
		const first = await readSuccess<Applied>(await apply(change_id, 'k1'));
		const again = await readSuccess<Applied>(await apply(change_id, 'k2'));
		expect(again.data).toEqual(first.data);
		expect(again.meta.warnings[0]).toContain('already done');
		expect(changes.text('Alpha.md')?.match(/two/g)).toHaveLength(1);
		await undo(change_id, 'k3');
		await readFailure(await apply(change_id, 'k4'), 409, 'PLAN_EXPIRED');
		expect(changes.text('Alpha.md')).toBe(TEXT);
	});

	it('works for undo after a restart', async () => {
		const first = await setUp();
		const { change_id } = await first.plan(APPEND);
		await first.apply(change_id, 'k1');
		const reopen = async () => setUp({ changes: await openChanges({ mock: first.changes.mock, root: first.changes.root }) });

		const answer = await readSuccess<Applied>(await (await reopen()).undo(change_id, 'k2'));
		expect(first.changes.text('Alpha.md')).toBe(TEXT);
		const again = await readSuccess<Applied>(await (await reopen()).undo(change_id, 'k2'));
		expect(again.data).toEqual(answer.data);
		expect(first.changes.text('Alpha.md')).toBe(TEXT);
	});
});

describe('a plan', () => {
	it('expires after ten minutes', async () => {
		const { changes, plan, apply } = await setUp();
		const { change_id } = await plan(APPEND);
		changes.clock.now += PLAN_LIFETIME_MS;
		const body = await readFailure(await apply(change_id, 'k1'), 409, 'PLAN_EXPIRED');
		expect(body.error.recovery?.action).toBe('plan_again');
	});

	it('is refused when it would change nothing, or misspells a field', async () => {
		const { post, planBody } = await setUp();
		await readFailure(await post('plan', planBody({ type: 'replace_file', content: TEXT })), 400, 'INVALID_ARGUMENT');
		await readFailure(await post('plan', planBody({ ...APPEND, headings: ['Tasks'] })), 400, 'INVALID_ARGUMENT');
	});

	it('takes a body larger than other routes do, up to its own published limit', async () => {
		const { post, planBody } = await setUp();
		await readSuccess(await post('plan', planBody({ ...APPEND, content: 'x'.repeat(MAX_REQUEST_BODY_BYTES * 2) })));
		const body = await readFailure(await post('plan', planBody({ ...APPEND, content: 'x'.repeat(MAX_CHANGE_BODY_BYTES) })), 413, 'FILE_TOO_LARGE');
		expect(body.error.recovery?.parameters).toEqual({ max_change_body_bytes: MAX_CHANGE_BODY_BYTES });
	});
});

describe('every operation', () => {
	const NOTE = '---\ndone: false\n---\n# Alpha\none\n\n## Tasks\n- a\n';
	const after = (from: string, to: string): string => NOTE.replace(from, to);
	const EDITS: readonly [object, string][] = [
		[{ type: 'replace_file', content: 'new\n' }, 'new\n'],
		[{ type: 'append_to_section', heading: ['Tasks'], content: '- b' }, after('- a\n', '- a\n- b\n')],
		[{ type: 'replace_section', heading: ['Tasks'], content: '- b' }, after('- a', '- b')],
		[{ type: 'insert_before', heading: ['Tasks'], content: 'x' }, after('## Tasks', 'x\n\n## Tasks')],
		[{ type: 'insert_after', heading: ['Tasks'], content: 'x' }, after('- a\n', '- a\nx\n')],
		[{ type: 'replace_text', find: 'Alpha\none', replace: 'Alpha\ntwo', expected_count: 1 }, after('Alpha\none', 'Alpha\ntwo')],
		[{ type: 'set_properties', properties: { done: true } }, after('false', 'true')],
		[{ type: 'remove_properties', names: ['done'] }, '# Alpha\none\n\n## Tasks\n- a\n'],
		[
			{ type: 'edit_note', edits: [{ type: 'set_properties', properties: { done: true } }, { type: 'append_to_section', heading: ['Tasks'], content: '- b' }] },
			after('false', 'true').replace('- a\n', '- a\n- b\n'),
		],
	];

	// A mark and Windows line endings survive every edit and its undo.
	it.each(
		EDITS.flatMap(([operation, expected]) =>
			[
				(text: string) => text,
				(text: string) => `\ufeff${text.replace(/\n/g, '\r\n')}`,
			].map((form, index) => [(operation as { type: string }).type, index === 0 ? 'plain' : 'BOM and CRLF', operation, form(NOTE), form(expected)] as const),
		),
	)('%s: stale is refused, a retry changes nothing, undo restores (%s)', async (type, form, operation, text, expected) => {
		const { changes, post, planBody, plan, apply, undo } = await setUp({ files: [{ path: 'Alpha.md', content: text }] });
		await readFailure(await post('plan', { ...planBody(operation), expected_revision: revisionOf('old') }), 409, 'REVISION_CONFLICT');

		const { change_id, new_revision } = await plan(operation);
		const answer = await readSuccess<Applied>(await apply(change_id, 'k1'));
		// replace_file stores exactly what it was given, apart from the mark the file already has.
		const wanted = type === 'replace_file' && form !== 'plain' ? '\ufeffnew\n' : expected;
		expect(changes.text('Alpha.md')).toBe(wanted);
		expect(new_revision).toBe(revisionOf(wanted.replace(/^\ufeff/, '')));

		expect((await readSuccess<Applied>(await apply(change_id, 'k1'))).data).toEqual(answer.data);
		expect(changes.text('Alpha.md')).toBe(wanted);

		await readSuccess(await undo(change_id, 'k2'));
		expect(changes.text('Alpha.md')).toBe(text);
	});

	it('create_file makes the folders, and never overwrites', async () => {
		const { changes, post, plan, apply, undo } = await setUp();
		const create = { type: 'create_file', content: 'new\n' };
		await readFailure(await post('plan', { path: 'Alpha.md', expected_revision: null, operation: create }), 409, 'REVISION_CONFLICT');
		await readFailure(await post('plan', { path: 'B.md', expected_revision: revisionOf(''), operation: create }), 400, 'INVALID_ARGUMENT');

		const [one, two] = [await plan(create, 'New/Deep/Note.md'), await plan({ ...create, content: 'other' }, 'New/Deep/Note.md')];
		expect(one).toMatchObject({ previous_revision: null, required_scopes: ['vault:create'] });
		const answers = await Promise.all([apply(one.change_id, 'k1'), apply(two.change_id, 'k2')]);
		expect(answers.map(({ status }) => status)).toEqual([200, 409]);
		expect(changes.text('New/Deep/Note.md')).toBe('new\n');
		await readSuccess(await apply(one.change_id, 'k1'));

		await readSuccess(await undo(one.change_id, 'k3'));
		expect(changes.text('New/Deep/Note.md')).toBeNull();
	});

	it('create_file refuses a name taken in other letter case', async () => {
		const { changes, plan, apply } = await setUp();
		const { change_id } = await plan({ type: 'create_file', content: 'x' }, 'ALPHA.md');
		await readFailure(await apply(change_id, 'k1'), 409, 'REVISION_CONFLICT');
		expect(changes.text('Alpha.md')).toBe(TEXT);
	});

	it('move_file warns about links, never overwrites, and moves back', async () => {
		const { changes, post, planBody, apply, undo } = await setUp({
			files: [ALPHA, { path: 'Beta.md', content: '[[Alpha]]', links: ['Alpha'] }],
		});
		await readFailure(await post('plan', planBody({ type: 'move_file', to_path: 'Beta.md' })), 409, 'REVISION_CONFLICT');
		const { data, meta } = await readSuccess<Plan>(await post('plan', planBody({ type: 'move_file', to_path: 'Old/Alpha.md' })));
		expect(data.to_path).toBe('Old/Alpha.md');
		expect(meta.warnings).toEqual([expect.stringContaining('1 note(s) link to this one')]);

		await readSuccess(await apply(data.change_id, 'k1'));
		await readSuccess(await apply(data.change_id, 'k1'));
		expect([changes.text('Alpha.md'), changes.text('Old/Alpha.md')]).toEqual([null, TEXT]);
		await readSuccess(await undo(data.change_id, 'k2'));
		expect([changes.text('Alpha.md'), changes.text('Old/Alpha.md')]).toEqual([TEXT, null]);
	});

	it('delete_file needs its own switch and scope, and can be undone', async () => {
		const off = await setUp({ features: ['changes'] });
		const refused = await readFailure(await off.post('plan', off.planBody({ type: 'delete_file' })), 503, 'FEATURE_DISABLED');
		expect(refused.error.recovery?.parameters).toEqual({ feature: 'delete' });

		const { changes, plan, apply, undo, scopes } = await setUp();
		const { change_id } = await plan({ type: 'delete_file' });
		scopes.held = ROLE_SCOPES.writer.filter((scope) => scope !== 'vault:delete');
		await readFailure(await apply(change_id, 'k1'), 403, 'PERMISSION_DENIED');
		expect(changes.text('Alpha.md')).toBe(TEXT);

		scopes.held = ROLE_SCOPES.writer;
		await readSuccess(await apply(change_id, 'k1'));
		await readSuccess(await apply(change_id, 'k1'));
		expect(changes.text('Alpha.md')).toBeNull();
		await readSuccess(await undo(change_id, 'k2'));
		expect(changes.text('Alpha.md')).toBe(TEXT);
	});

	it.each(['../x.md', '.obsidian/x.md', 'x.txt', 'a:b.md', 'a#b.md', 'a[b].md', 'folder./x.md'])('refuses the new path %s', async (path) => {
		const { post, planBody } = await setUp();
		await readFailure(await post('plan', { path, expected_revision: null, operation: { type: 'create_file', content: 'x' } }), 400, 'INVALID_PATH');
		await readFailure(await post('plan', planBody({ type: 'move_file', to_path: path })), 400, 'INVALID_PATH');
	});
});

describe('an undo that removes a note', () => {
	it('needs what deleting needs, so turning "Delete notes" off holds', async () => {
		const features: FeatureId[] = ['changes', 'delete'];
		const { changes, plan, apply, undo, scopes } = await setUp({ features });
		const { change_id } = await plan({ type: 'delete_file' });
		await readSuccess(await apply(change_id, 'k1'));
		const restored = await changes.service.undoAsUser(change_id);

		features.pop();
		await readFailure(await undo(restored.change, 'k2'), 503, 'FEATURE_DISABLED');
		features.push('delete');
		scopes.held = ROLE_SCOPES.writer.filter((scope) => scope !== 'vault:delete');
		await readFailure(await undo(restored.change, 'k3'), 403, 'PERMISSION_DENIED');
		expect(changes.text('Alpha.md')).toBe(TEXT);
	});
});

describe('who may change notes', () => {
	it('lets a reader plan, and nothing more', async () => {
		const { plan, apply, undo, scopes } = await setUp();
		scopes.held = ROLE_SCOPES.reader;
		const { change_id } = await plan(APPEND);
		await readFailure(await apply(change_id, 'k1'), 403, 'PERMISSION_DENIED');
		await readFailure(await undo(change_id, 'k1'), 403, 'PERMISSION_DENIED');
	});

	it('refuses all three while the switch is off', async () => {
		const { post, planBody, apply, undo } = await setUp({ features: [] });
		for (const answer of [await post('plan', planBody(APPEND)), await apply('c', 'k'), await undo('c', 'k')]) {
			await readFailure(answer, 503, 'FEATURE_DISABLED');
		}
	});

	it('reports a history that cannot be written, in capabilities too', async () => {
		const { changes, app, post, planBody } = await setUp();
		vi.spyOn(changes.history, 'problem').mockReturnValue('broken');
		await readFailure(await post('plan', planBody(APPEND)), 503, 'JOURNAL_UNAVAILABLE');
		const report = await readSuccess<{ features: { id: string; unavailable_reason: string | null }[] }>(await app.request('/v1/capabilities'));
		expect(report.data.features.find(({ id }) => id === 'changes')?.unavailable_reason).toBe('JOURNAL_UNAVAILABLE');
	});
});

describe('a session limited to one folder', () => {
	const IN = 'Projects/X/A.md';
	const OUT = 'Projects/X2/B.md';
	const limited = caller({ session: 'sess_2', folder: 'projects/x' });
	const free = caller({ session: 'sess_1' });
	const start = async () => {
		const changes = await openChanges({ files: [{ path: IN, content: TEXT }, { path: OUT, content: TEXT }] });
		const { service } = changes;
		const text = (path: string): string | null => changes.text(path);
		const at = (path: string, operation: Operation) => ({ path, expectedRevision: text(path) === null ? null : revisionOf(TEXT), operation });
		const denied = async (act: Promise<unknown>): Promise<void> => {
			await expect(act).rejects.toMatchObject({ code: 'PERMISSION_DENIED', details: { folder: 'projects/x' }, recovery: { action: 'report_to_opener' } });
			expect([text(IN), text(OUT), text('New.md')]).toEqual([TEXT, TEXT, null]);
		};
		return { service, text, at, denied };
	};
	const OPERATIONS: readonly (readonly [string, Operation])[] = [
		['New.md', { type: 'create_file', content: 'x' }],
		['New.md', { type: 'create_from_template', template: 'T.md', answers: undefined }],
		[OUT, { type: 'replace_file', content: 'x' }],
		[OUT, { type: 'append_to_section', heading: ['Alpha'], content: 'x' }],
		[OUT, { type: 'replace_section', heading: ['Tasks'], content: 'x' }],
		[OUT, { type: 'insert_before', heading: ['Tasks'], content: 'x' }],
		[OUT, { type: 'insert_after', heading: ['Tasks'], content: 'x' }],
		[OUT, { type: 'replace_text', find: 'one', replace: 'x', expected_count: 1 }],
		[OUT, { type: 'set_properties', properties: { a: 1 } }],
		[OUT, { type: 'remove_properties', names: ['a'] }],
		[OUT, { type: 'edit_note', edits: [{ type: 'append_to_section', content: 'x' }] }],
		[OUT, { type: 'delete_file' }],
		[OUT, { type: 'move_file', to_path: 'Projects/X/B.md' }],
		[IN, { type: 'move_file', to_path: 'New.md' }],
	];

	it('covers every operation', () => {
		expect(new Set(OPERATIONS.map(([, { type }]) => type))).toEqual(new Set([...Object.keys(OPERATION_SCOPES), 'edit_note']));
	});

	it.each(OPERATIONS)('refuses a change to %s: %o', async (path, operation) => {
		const { service, at, denied } = await start();
		const features = { ...limited, gate: { enabled: ['changes', 'delete', 'templates'] as const, dependencies: { ...NO_DEPENDENCIES, templater: true } } };
		await denied(service.plan(at(path, operation), features));
		await denied(service.change(at(path, operation), features));
	});

	it('refuses to apply a plan another session made, and to undo a change outside', async () => {
		const { service, text, at, denied } = await start();
		const append: Operation = { type: 'append_to_section', heading: ['Alpha'], content: 'x' };
		const plan = await service.plan(at(OUT, append), free);
		await denied(service.apply(plan.change, 'k1', limited));
		const moved = await service.plan(at(IN, { type: 'move_file', to_path: 'New.md' }), free);
		await denied(service.apply(moved.change, 'k2', limited));

		await service.apply(moved.change, 'k3', free);
		await expect(service.undo(moved.change, 'k4', limited)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
		expect(text('New.md')).toBe(TEXT);
	});

	it('changes notes in it, and moves them within it', async () => {
		const { service, text, at } = await start();
		await service.change(at(IN, { type: 'move_file', to_path: 'Projects/X/Sub/A.md' }), limited);
		expect(text('Projects/X/Sub/A.md')).toBe(TEXT);
	});
});

describe('when Obsidian fails', () => {
	it('says the note is as it was, and lets the same key try again', async () => {
		const { changes, plan, apply } = await setUp();
		const { change_id } = await plan(APPEND);
		vi.spyOn(changes.mock.vault, 'process').mockRejectedValueOnce(new Error('EIO /Users/someone/secret'));
		const body = await readFailure(await apply(change_id, 'k1'), 500, 'INTERNAL_ERROR');
		expect(JSON.stringify(body)).not.toContain('secret');
		await readSuccess(await apply(change_id, 'k1'));
	});

	it('treats a note it did not trash as still there', async () => {
		const { changes, plan, apply } = await setUp();
		const { change_id } = await plan({ type: 'delete_file' });
		vi.spyOn(changes.mock.fileManager, 'trashFile').mockResolvedValueOnce(false as never);
		await readFailure(await apply(change_id, 'k1'), 500, 'INTERNAL_ERROR');
		expect(changes.history.changes().at(-1)?.outcome).toBe('failed');
	});
});

describe('adding text without reading first', () => {
	const LINE = { type: 'append_to_section', heading: ['Tasks'], content: '- b' } as const;
	const ADD = { path: 'Alpha.md', expected_revision: 'any', operation: LINE };
	const count = (changes: Changes) => changes.text('Alpha.md')?.split('\n').filter((each) => each === '- b').length;
	/** Obsidian saves something else just before the plugin writes, this many times. */
	const interrupt = (changes: Changes, times: number) => {
		const process = changes.mock.vault.process.bind(changes.mock.vault);
		const spy = vi.spyOn(changes.mock.vault, 'process');
		for (let time = 1; time <= times; time += 1) {
			spy.mockImplementationOnce(async (file, change) => {
				await process(file, (text) => `${text}by hand ${String(time)}\n`);
				return process(file, change);
			});
		}
	};

	it('adds to the note as it is, never hands out a revision nobody read, and can be undone', async () => {
		const { changes, change, undo } = await setUp();
		const { data } = await readSuccess<Applied>(await change(ADD));
		expect(data).toMatchObject({ operation: 'append_to_section', previous_revision: revisionOf(TEXT), new_revision: null });
		expect(changes.text('Alpha.md')).toBe(`${TEXT}- b\n`);
		expect(changes.service.recent(1)[0]?.record).toMatchObject({ before: revisionOf(TEXT), after: revisionOf(`${TEXT}- b\n`) });
		await readSuccess(await undo(data.change_id, 'k'));
		expect(changes.text('Alpha.md')).toBe(TEXT);
	});

	it('loses nothing and refuses nobody when five agents add at once', async () => {
		const { changes } = await setUp();
		const { service } = changes;
		const jobs = Array.from({ length: 25 }, (_, index) =>
			service.change({ path: 'Alpha.md', expectedRevision: 'any', operation: { ...LINE, content: `- ${String(index)}` } }, caller({ session: `sess_${String(index % 5)}` })));
		await Promise.all(jobs);
		expect(changes.text('Alpha.md')).toBe(`${TEXT}${jobs.map((_, index) => `- ${String(index)}\n`).join('')}`);
	});

	it('is made once when the same request comes again, and again after an undo', async () => {
		const { changes, change, undo, role } = await setUp();
		const answers = await Promise.all([change(ADD), change(ADD)].map(async (answer) => readSuccess<Applied>(await answer)));
		expect(answers[1]?.data).toEqual(answers[0]?.data);
		expect(answers.map(({ meta }) => meta.warnings)).toEqual([
			[expect.stringContaining('new_revision is null')],
			[expect.stringContaining('already done'), expect.stringContaining('new_revision is null')],
		]);
		await readSuccess(await change({ ...ADD, operation: { ...LINE, content: '- c' } }));
		expect((await readSuccess<Applied>(await change(ADD))).data).toEqual(answers[0]?.data);
		expect(count(changes)).toBe(1);

		await undo(changes.service.recent(1)[0]?.record.change ?? '', 'k1');
		await readSuccess(await undo(answers[0]?.data.change_id ?? '', 'k2'));
		expect(count(changes)).toBe(0);
		await readSuccess(await change(ADD));
		expect(count(changes)).toBe(1);

		// Another agent that adds the same line means it.
		role.id = 'cred_2';
		await readSuccess(await change(ADD));
		expect(count(changes)).toBe(2);
	});

	it('keeps what the user typed in that instant, and gives up after three tries', async () => {
		const { changes, change } = await setUp();
		interrupt(changes, 2);
		await readSuccess(await change(ADD));
		expect(changes.text('Alpha.md')).toBe(`${TEXT}by hand 1\nby hand 2\n- b\n`);

		const busy = await setUp();
		interrupt(busy.changes, 3);
		await readFailure(await busy.change(ADD), 409, 'REVISION_CONFLICT');
		expect(busy.changes.text('Alpha.md')).toBe(`${TEXT}by hand 1\nby hand 2\nby hand 3\n`);
	});

	it('does not try again when nobody knows whether the text was written', async () => {
		const { changes, change } = await setUp();
		const process = changes.mock.vault.process.bind(changes.mock.vault);
		const spy = vi.spyOn(changes.mock.vault, 'process').mockImplementationOnce(async (file, edit) => {
			await process(file, edit);
			await process(file, (text) => `${text}by hand\n`);
			throw new Error('disk');
		});
		await readFailure(await change(ADD), 409, 'REVISION_CONFLICT');
		await readFailure(await change(ADD), 409, 'REVISION_CONFLICT');
		expect(spy).toHaveBeenCalledTimes(1);
		expect(count(changes)).toBe(1);
	});

	it.each<[string, object]>([
		['replace_section', { type: 'replace_section', heading: ['Tasks'], content: 'x' }],
		['insert_after', { type: 'insert_after', heading: ['Tasks'], content: 'x' }],
		['set_properties', { type: 'set_properties', properties: { a: 1 } }],
		['edit_note', { type: 'edit_note', edits: [LINE] }],
		['move_file', { type: 'move_file', to_path: 'B.md' }],
		['create_file', { type: 'create_file', content: 'x' }],
		['a heading that is not there', { ...LINE, heading: ['No'] }],
	])('is refused for %s', async (_, operation) => {
		const { changes, change } = await setUp();
		await readFailure(await change({ ...ADD, operation }), 400, 'INVALID_ARGUMENT');
		expect(changes.text('Alpha.md')).toBe(TEXT);
	});

	it('is refused for a plan, a missing note, a reader, and with the switch off', async () => {
		const { changes, change, post, scopes } = await setUp();
		const { error } = await readFailure(await post('plan', ADD), 400, 'INVALID_ARGUMENT');
		expect(error.recovery).toEqual({ action: 'correct_request_parameters', parameters: { field: 'expected_revision' } });
		await readFailure(await change({ ...ADD, path: 'No.md' }), 404, 'NOTE_NOT_FOUND');
		scopes.held = ROLE_SCOPES.reader;
		await readFailure(await change(ADD), 403, 'PERMISSION_DENIED');
		expect(changes.text('Alpha.md')).toBe(TEXT);
		await readFailure(await (await setUp({ features: [] })).change(ADD), 503, 'FEATURE_DISABLED');
	});

	it('holds to a folder, and leaves templates alone', async () => {
		const files = [{ path: 'Templates/T.md', content: TEXT }];
		const templates: TemplatePort = { folder: () => 'Templates', render: () => Promise.reject(new Error('not used')) };
		const changes = await openChanges({ files, templates });
		const add = (options: Parameters<typeof caller>[0]) =>
			changes.service.change({ path: 'Templates/T.md', expectedRevision: 'any', operation: LINE }, caller(options));
		await expect(add({ folder: 'Projects' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED', details: { folder: 'Projects' } });
		await expect(add({ features: ['changes', 'templates'] })).rejects.toMatchObject({ code: 'PERMISSION_DENIED', details: { folder: 'Templates' } });
		expect(changes.text('Templates/T.md')).toBe(TEXT);
	});
});

describe('correcting exact text without reading first', () => {
	const FIX = { type: 'replace_text', find: '- [ ] a', replace: '- [x] a', expected_count: 1 } as const;
	const NOTE = '# Alpha\n- [ ] a\n- [ ] b\n';
	const DONE = NOTE.replace(FIX.find, FIX.replace);
	const files = [{ path: 'Alpha.md', content: NOTE }];
	const body = (operation: object = FIX) => ({ path: 'Alpha.md', expected_revision: 'any', operation });
	const rewrite = async (changes: Changes, edit: (text: string) => string): Promise<void> => {
		const file = changes.mock.vault.getFileByPath('Alpha.md');
		if (file !== null) {
			await changes.mock.vault.process(file, edit);
		}
	};

	it('changes only that text, hands out no revision, says why, and can be undone', async () => {
		const { changes, change, undo } = await setUp({ files });
		const { data, meta } = await readSuccess<Applied>(await change(body()));
		expect(data).toMatchObject({ operation: 'replace_text', previous_revision: revisionOf(NOTE), new_revision: null });
		expect(meta.warnings).toEqual([expect.stringMatching(/^Saved as sent, so there is no need to read it back\. new_revision is null.*"any" again.*needs a read/)]);
		expect(changes.text('Alpha.md')).toBe(DONE);
		await readSuccess(await undo(data.change_id, 'k'));
		expect(changes.text('Alpha.md')).toBe(NOTE);
	});

	it('refuses nobody and loses nothing when five agents add and correct at once', async () => {
		const { changes } = await setUp({ files: [{ path: 'Alpha.md', content: '# Log\n' }] });
		const agents = Array.from({ length: 5 }, async (_, agent) => {
			const send = (operation: Operation) =>
				changes.service.change({ path: 'Alpha.md', expectedRevision: 'any', operation }, caller({ session: `sess_${String(agent)}` }));
			for (let row = 0; row < 5; row += 1) {
				const line = `| ${String(agent)}.${String(row)} |`;
				await send({ type: 'append_to_section', content: `${line} keep |` });
				await send({ type: 'replace_text', find: `${line} keep |`, replace: `${line} drop |`, expected_count: 1 });
			}
		});
		await Promise.all(agents);
		const rows = Array.from({ length: 25 }, (_, index) => `| ${String(Math.floor(index / 5))}.${String(index % 5)} | drop |`);
		expect(changes.text('Alpha.md')?.trimEnd().split('\n').slice(1).sort()).toEqual(rows);
	});

	it.each([
		['is not there', '- [ ] c', 0],
		['is there twice', '- [ ]', 2],
	])('is refused when the text %s, with the number found', async (_, find, found) => {
		const { changes, change } = await setUp({ files });
		const { error } = await readFailure(await change(body({ ...FIX, find })), 400, 'INVALID_ARGUMENT');
		expect(error.recovery?.parameters).toMatchObject({ found });
		expect(changes.text('Alpha.md')).toBe(NOTE);
	});

	it.each<[string, object]>([
		['a count above 1', { ...FIX, find: '- [ ]', expected_count: 2 }],
		['a correction inside edit_note', { type: 'edit_note', edits: [FIX] }],
	])('is refused for %s', async (_, operation) => {
		const { changes, change } = await setUp({ files });
		const { error } = await readFailure(await change(body(operation)), 400, 'INVALID_ARGUMENT');
		expect(error.recovery?.parameters).toMatchObject({ field: 'expected_revision' });
		expect(changes.text('Alpha.md')).toBe(NOTE);
	});

	it('is refused when the same text is there again, which may be another agent\'s, until find says which', async () => {
		const { changes, change } = await setUp({ files });
		await readSuccess(await change(body()));
		await rewrite(changes, (text) => `${text}B ${FIX.find}\n`);
		const { error } = await readFailure(await change(body()), 409, 'REVISION_CONFLICT');
		expect(error.message).toContain('longer find');
		expect(error.recovery?.parameters).toEqual({ path: 'Alpha.md' });
		expect(changes.text('Alpha.md')).toBe(`${DONE}B ${FIX.find}\n`);
		await readSuccess(await change(body({ ...FIX, find: `B ${FIX.find}`, replace: `B ${FIX.replace}` })));
		expect(changes.text('Alpha.md')).toBe(`${DONE}B ${FIX.replace}\n`);
	});

	it('gives the first answer again when the note is gone since', async () => {
		const { changes, change } = await setUp({ files });
		const first = await readSuccess<Applied>(await change(body()));
		const file = changes.mock.vault.getFileByPath('Alpha.md');
		await changes.mock.vault.rename(file as never, 'Moved.md');
		expect((await readSuccess<Applied>(await change(body()))).data).toEqual(first.data);
	});

	it('gives the first answer again after a lost one, and does not after an undo', async () => {
		const { changes, change, undo } = await setUp({ files });
		const first = await readSuccess<Applied>(await change(body()));
		await rewrite(changes, (text) => `${text}by hand\n`);
		const again = await readSuccess<Applied>(await change(body()));
		expect(again.data).toEqual(first.data);
		expect(again.meta.warnings[0]).toContain('already done');
		await rewrite(changes, () => DONE);
		await readSuccess(await undo(first.data.change_id, 'k'));
		await rewrite(changes, () => '# Alpha\n');
		await readFailure(await change(body()), 400, 'INVALID_ARGUMENT');
	});

	it.each([
		['the new text holds the old one', 'a', 'a b', 'x a\n', 'x a b\n'],
		['the old text appears again around the new one', 'ab', 'b', 'aab\n', 'ab\n'],
		['the same, with Windows line endings', 'a\nb', 'a\nb\nc', 'a\r\nb\r\n', 'a\r\nb\r\nc\r\n'],
	])('is not made twice after a lost answer when %s', async (_, find, replace, before, after) => {
		const { changes, change } = await setUp({ files: [{ path: 'Alpha.md', content: before }] });
		const operation = { ...FIX, find, replace };
		const first = await readSuccess<Applied>(await change(body(operation)));
		expect((await readSuccess<Applied>(await change(body(operation)))).data).toEqual(first.data);
		expect(changes.text('Alpha.md')).toBe(after);
	});

	it('keeps what the user typed in that instant, and refuses when they removed the text', async () => {
		const interrupted = async (edit: (text: string) => string) => {
			const { changes, change } = await setUp({ files });
			const process = changes.mock.vault.process.bind(changes.mock.vault);
			vi.spyOn(changes.mock.vault, 'process').mockImplementationOnce(async (file, write) => {
				await process(file, edit);
				return process(file, write);
			});
			return { changes, answer: await change(body()) };
		};
		const typed = await interrupted((text) => `${text}by hand\n`);
		await readSuccess(typed.answer);
		expect(typed.changes.text('Alpha.md')).toBe(`${DONE}by hand\n`);

		const removed = await interrupted(() => '# Alpha\n');
		await readFailure(removed.answer, 400, 'INVALID_ARGUMENT');
		expect(removed.changes.text('Alpha.md')).toBe('# Alpha\n');
	});

	it('is refused for a plan, a reader, another folder, and a template', async () => {
		const { changes, change, post, scopes } = await setUp({ files });
		await readFailure(await post('plan', body()), 400, 'INVALID_ARGUMENT');
		scopes.held = ROLE_SCOPES.reader;
		await readFailure(await change(body()), 403, 'PERMISSION_DENIED');
		expect(changes.text('Alpha.md')).toBe(NOTE);

		const templates: TemplatePort = { folder: () => 'Templates', render: () => Promise.reject(new Error('not used')) };
		const other = await openChanges({ files: [{ path: 'Templates/T.md', content: NOTE }], templates });
		const fix = (options: Parameters<typeof caller>[0]) =>
			other.service.change({ path: 'Templates/T.md', expectedRevision: 'any', operation: FIX }, caller(options));
		await expect(fix({ folder: 'Projects' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED', details: { folder: 'Projects' } });
		await expect(fix({ features: ['changes', 'templates'] })).rejects.toMatchObject({ code: 'PERMISSION_DENIED', details: { folder: 'Templates' } });
		expect(other.text('Templates/T.md')).toBe(NOTE);
	});
});

describe('the way out of a conflict', () => {
	const stale = (operation: object) => ({ path: 'Alpha.md', expected_revision: revisionOf('old'), operation });
	const fix = { type: 'replace_text', find: 'one', replace: 'two', expected_count: 1 };
	const BETA: MockFileFixture = { path: 'Beta.md', content: 'taken' };
	const hintOf = async (answer: Response) => (await readFailure(answer, 409, 'REVISION_CONFLICT')).error;
	const reading = (path: string) => ({ action: 'read_latest', tool: 'read_note', parameters: { path } });
	type App = Awaited<ReturnType<typeof setUp>>['app'];
	/** Do what the hint says, to the letter. */
	const follow = (app: App, { recovery }: Awaited<ReturnType<typeof hintOf>>) =>
		app.request(`/v1/note?${new URLSearchParams(recovery?.parameters as Record<string, string>).toString()}`, {
			headers: { authorization: 'Bearer aic_test' },
		});

	it.each<[string, object, string]>([
		['append_to_section', APPEND, '# Alpha\none\ntwo\n\n## Tasks\n- a\n- theirs\n'],
		['replace_text', fix, '# Alpha\ntwo\n\n## Tasks\n- a\n- theirs\n'],
	])('is the same %s with "any", which is made once and keeps the other text', async (_, operation, text) => {
		const { changes, change, planBody } = await setUp();
		const body = planBody(operation);
		await changes.writer.edit('Alpha.md', (now) => `${now}- theirs\n`);
		const { message, recovery } = await hintOf(await change(body));
		expect(recovery).toEqual({ action: 'send_again_with', tool: 'change_note', parameters: { path: 'Alpha.md', expected_revision: 'any' } });
		expect(message).toContain('needs no read');
		const again = { ...body, ...recovery?.parameters };
		await readSuccess(await change(again));
		await readSuccess(await change(again));
		expect(changes.text('Alpha.md')).toBe(text);
	});

	it('is a read that works for everything else', async () => {
		const { app, changes, change, post, plan, apply, undo } = await setUp();
		const done = await plan(APPEND);
		await apply(done.change_id, 'k1');
		const late = await plan({ ...APPEND, content: 'late' });
		await changes.writer.edit('Alpha.md', (now) => `${now}- theirs\n`);
		const answers = [
			await change(stale({ ...fix, expected_count: 2 })),
			await change(stale({ type: 'replace_section', heading: ['Tasks'], content: 'x' })),
			await post('plan', stale(APPEND)),
			await apply(late.change_id, 'k2'),
			await undo(done.change_id, 'k3'),
		];
		for (const answer of answers) {
			const error = await hintOf(answer);
			expect(error.recovery).toEqual(reading('Alpha.md'));
			expect((await readSuccess<{ content: string }>(await follow(app, error))).data.content).toContain('- theirs');
		}
	});

	it('is a read of the note that is in the way, and the message says so', async () => {
		const { app, post, planBody } = await setUp({ files: [ALPHA, BETA] });
		for (const body of [planBody({ type: 'move_file', to_path: 'Beta.md' }), { ...planBody({ type: 'create_file', content: 'x' }, 'Beta.md'), expected_revision: null }]) {
			const error = await hintOf(await post('plan', body));
			expect(error.message).toContain('That path is taken');
			expect(error.recovery).toEqual(reading('Beta.md'));
			expect((await readSuccess<{ content: string }>(await follow(app, error))).data.content).toBe('taken');
		}
	});

	it('finds a note whose name differs only in letter case', async () => {
		const { app, plan, apply } = await setUp();
		const error = await hintOf(await apply((await plan({ type: 'create_file', content: 'x' }, 'ALPHA.md')).change_id, 'k1'));
		expect(error.recovery).toEqual(reading('ALPHA.md'));
		const gone = (await readFailure(await follow(app, error), 404, 'NOTE_NOT_FOUND')).error;
		expect(gone.recovery).toMatchObject({ tool: 'search_metadata' });
		const found = await app.request('/v1/search/metadata', {
			method: 'POST',
			headers: { authorization: 'Bearer aic_test', 'content-type': 'application/json' },
			body: JSON.stringify(gone.recovery?.parameters),
		});
		expect(JSON.stringify((await readSuccess(found)).data)).toContain('"Alpha.md"');
	});

	it('is a read when it is not known what was written, because "any" could write it twice', async () => {
		const { changes, change, planBody } = await setUp();
		const body = planBody(APPEND);
		const process = changes.mock.vault.process.bind(changes.mock.vault);
		vi.spyOn(changes.mock.vault, 'process').mockImplementationOnce(async (file, edit) => {
			await process(file, edit);
			await process(file, (text) => `${text}by hand\n`);
			throw new Error('disk');
		});
		// The second time the note is simply at another revision, which must not hide what happened the first time.
		for (const answer of [await change(body), await change(body)]) {
			const { error } = await readFailure(answer, 409, 'REVISION_CONFLICT');
			expect(error.recovery).toEqual(reading('Alpha.md'));
		}
	});
});

describe('a change in one step', () => {
	it('changes the note, answers without its text, and can be undone', async () => {
		const { changes, change, planBody, undo } = await setUp();
		const { data, meta } = await readSuccess<Applied>(await change(planBody(APPEND)));
		expect(data).toMatchObject({ operation: 'append_to_section', path: 'Alpha.md', previous_revision: revisionOf(TEXT) });
		expect(JSON.stringify(data)).not.toContain('two');
		expect(meta.warnings).toEqual([]);
		expect(changes.text('Alpha.md')).toBe('# Alpha\none\ntwo\n\n## Tasks\n- a\n');

		await readSuccess(await undo(data.change_id, 'k'));
		expect(changes.text('Alpha.md')).toBe(TEXT);
	});

	it('makes several edits as one change with one undo, or none', async () => {
		const { changes, change, planBody, undo, plan } = await setUp();
		const line = { type: 'append_to_section', heading: ['Tasks'], content: '- b' };
		const edits = [{ type: 'set_properties', properties: { a: 1 } }, line, line];
		expect((await plan({ type: 'edit_note', edits })).required_scopes).toEqual(['metadata:write', 'vault:update']);

		const wrong = await change(planBody({ type: 'edit_note', edits: [...edits, { ...line, heading: ['No'] }] }));
		const { error } = await readFailure(wrong, 400, 'INVALID_ARGUMENT');
		expect(error.recovery?.parameters).toMatchObject({ field: 'operation.edits[3].heading', available_headings: [['Alpha'], ['Alpha', 'Tasks']] });
		expect(changes.text('Alpha.md')).toBe(TEXT);

		const { data } = await readSuccess<Applied>(await change(planBody({ type: 'edit_note', edits })));
		expect(data.operation).toBe('edit_note');
		expect(changes.text('Alpha.md')).toBe(`---\na: 1\n---\n${TEXT}- b\n- b\n`);
		expect(changes.journal.query({ limit: 9, path: 'Alpha.md' }).entries).toHaveLength(1);
		await readSuccess(await undo(data.change_id, 'k'));
		expect(changes.text('Alpha.md')).toBe(TEXT);
	});

	it.each([
		['nothing', []],
		['more than 20', Array.from({ length: 21 }, () => APPEND)],
		['a new note', [{ type: 'create_file', content: 'x' }]],
		['a whole new text', [{ type: 'replace_file', content: 'x' }]],
		['a delete', [{ type: 'delete_file' }]],
		['a move', [{ type: 'move_file', to_path: 'B.md' }]],
		['more of the same', [{ type: 'edit_note', edits: [APPEND] }]],
		['a misspelt field', [{ ...APPEND, headings: ['x'] }]],
	])('does not take %s as edits', async (_, edits) => {
		const { changes, change, planBody } = await setUp();
		await readFailure(await change(planBody({ type: 'edit_note', edits })), 400, 'INVALID_ARGUMENT');
		expect(changes.text('Alpha.md')).toBe(TEXT);
	});

	it('writes nothing on an old revision', async () => {
		const { changes, change, planBody } = await setUp();
		const before = planBody(APPEND);
		await readSuccess(await change(before));
		const now = changes.text('Alpha.md');
		await readFailure(await change({ ...before, operation: { ...APPEND, content: 'three' } }), 409, 'REVISION_CONFLICT');
		expect(changes.text('Alpha.md')).toBe(now);
	});

	it('is made once when the same request comes again, also at the same time', async () => {
		const { changes, change, planBody } = await setUp();
		const body = planBody(APPEND);
		const answers = await Promise.all([change(body), change(body)].map(async (answer) => readSuccess<Applied>(await answer)));
		const later = await readSuccess<Applied>(await change(body));
		expect(new Set([...answers, later].map(({ data }) => data.change_id)).size).toBe(1);
		expect(later.meta.warnings).toEqual([expect.stringContaining('already done')]);
		expect(changes.text('Alpha.md')?.match(/two/g)).toHaveLength(1);
	});

	it('is made again when the note is back where it was', async () => {
		const { changes, change, planBody, undo } = await setUp();
		const body = planBody(APPEND);
		const first = (await readSuccess<Applied>(await change(body))).data;
		await undo(first.change_id, 'k');
		expect((await readSuccess<Applied>(await change(body))).data.change_id).not.toBe(first.change_id);
		expect(changes.text('Alpha.md')).toContain('two');
	});

	it('never passes off the work of another session as its own', async () => {
		const { changes, change, planBody, role } = await setUp();
		const body = planBody(APPEND);
		await readSuccess(await change(body));
		role.id = 'cred_2';
		await readFailure(await change(body), 409, 'REVISION_CONFLICT');
		expect(changes.text('Alpha.md')?.match(/two/g)).toHaveLength(1);
	});

	it.each([['replace_file', { type: 'replace_file', content: 'x' }], ['delete_file', { type: 'delete_file' }]])(
		'does not take %s, which needs a look first',
		async (_, operation) => {
			const { changes, change, planBody } = await setUp();
			await readFailure(await change(planBody(operation)), 400, 'INVALID_ARGUMENT');
			expect(changes.text('Alpha.md')).toBe(TEXT);
		},
	);

	it('holds to the scope of each operation, and to the switch', async () => {
		const { changes, change, planBody, scopes } = await setUp();
		scopes.held = ROLE_SCOPES.reader;
		await readFailure(await change(planBody(APPEND)), 403, 'PERMISSION_DENIED');
		expect(changes.text('Alpha.md')).toBe(TEXT);
		const off = await setUp({ features: [] });
		await readFailure(await off.change(off.planBody(APPEND)), 503, 'FEATURE_DISABLED');
	});

	it('says how many notes link to one it moved', async () => {
		const { changes, change, planBody } = await setUp({ files: [ALPHA, { path: 'Beta.md', content: '[[Alpha]]', links: ['Alpha'] }] });
		const { data, meta } = await readSuccess<Applied>(await change(planBody({ type: 'move_file', to_path: 'New/Alpha.md' })));
		expect(data.to_path).toBe('New/Alpha.md');
		expect(meta.warnings).toEqual([expect.stringContaining('1 note(s) link')]);
		expect(changes.text('New/Alpha.md')).toBe(TEXT);
	});
});
