/** Plan, apply, and undo over HTTP: what docs/write-model.md promises an agent. */

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Scope } from '../../src/core/auth/scopes.js';
import { ROLE_SCOPES } from '../../src/core/auth/credentials.js';
import { PLAN_LIFETIME_MS } from '../../src/core/changes/service.js';
import { NO_DEPENDENCIES } from '../../src/core/dependencies.js';
import { MAX_CHANGE_BODY_BYTES, MAX_REQUEST_BODY_BYTES } from '../../src/core/limits.js';
import { revisionOf } from '../../src/core/vault/revision.js';
import type { FeatureId } from '../../src/toggles.js';
import type { MockFileFixture } from '../mocks/obsidian.js';
import { openChanges, type Changes } from '../support/changes-harness.js';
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
					scopes: scopes.held, expiresAt: null,
				}),
		},
	});
	const post = async (path: string, body: object): Promise<Response> =>
		app.request(`/v1/changes/${path}`, {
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
	return { changes, app, post, revision, planBody, plan, apply, undo, scopes, role };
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
	it('is refused when planning, with the current one', async () => {
		const { post, planBody } = await setUp();
		const body = await readFailure(
			await post('plan', { ...planBody(APPEND), expected_revision: revisionOf('old') }), 409, 'REVISION_CONFLICT',
		);
		expect(body.error.recovery?.parameters).toMatchObject({ current_revision: revisionOf(TEXT) });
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
		[{ type: 'insert_before', heading: ['Tasks'], content: 'x' }, after('## Tasks', 'x\n## Tasks')],
		[{ type: 'insert_after', heading: ['Tasks'], content: 'x' }, after('- a\n', '- a\nx\n')],
		[{ type: 'replace_text', find: 'Alpha\none', replace: 'Alpha\ntwo', expected_count: 1 }, after('Alpha\none', 'Alpha\ntwo')],
		[{ type: 'set_properties', properties: { done: true } }, after('false', 'true')],
		[{ type: 'remove_properties', names: ['done'] }, '# Alpha\none\n\n## Tasks\n- a\n'],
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
