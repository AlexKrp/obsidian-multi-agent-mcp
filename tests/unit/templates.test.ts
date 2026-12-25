/** Templates are programs. Most of these tests are about what they, and the agents that use them, cannot do. */

import type { App } from 'obsidian';
import { describe, expect, it } from 'vitest';

import type { Operation } from '../../src/core/changes/operations.js';
import { NO_DEPENDENCIES } from '../../src/core/dependencies.js';
import { revisionOf } from '../../src/core/vault/revision.js';
import { createTemplaterPort } from '../../src/integrations/obsidian-templater.js';
import type { FeatureId } from '../../src/toggles.js';
import { createMockApp } from '../mocks/obsidian.js';
import { caller, openChanges } from '../support/changes-harness.js';
import { fakeTemplater, withPlugins } from '../support/plugins.js';

const ALL: readonly FeatureId[] = ['changes', 'delete', 'templates'];

async function setUp(templates: Readonly<Record<string, string>>, folder = 'Templates') {
	const mock = createMockApp({ files: Object.entries(templates).map(([path, content]) => ({ path, content })) });
	const { plugin, acted } = fakeTemplater(mock, folder);
	withPlugins(mock, { 'templater-obsidian': plugin });
	const changes = await openChanges({ mock, templates: createTemplaterPort(mock as unknown as App) });
	const as = (features = ALL, more: Parameters<typeof caller>[0] = {}) => {
		const who = caller({ features, ...more });
		return { ...who, gate: { ...who.gate, dependencies: { ...NO_DEPENDENCIES, templater: true } } };
	};
	const plan = (operation: Operation, path = 'Notes/Kim.md', who = as()) => {
		const text = changes.text(path);
		return changes.service.plan({ path, expectedRevision: text === null ? null : revisionOf(text), operation }, who);
	};
	const use = (template: string, who = as(), answers?: Readonly<Record<string, string>>) => plan({ type: 'create_from_template', template, answers }, 'Notes/Kim.md', who);
	return { service: changes.service, mock, text: (path: string) => changes.text(path), plugin, acted, as, plan, use };
}

const refusal = (code: string, message = ''): unknown => expect.objectContaining({ code, message: expect.stringContaining(message) as string });

describe('create_from_template', () => {
	it('shows what the template makes, then creates exactly that, and can be undone', async () => {
		const { service, text, use, as, plugin } = await setUp({ 'Templates/T.md': '# <% tp.file.title %> in <% tp.file.folder() %><% tp.file.cursor() %><% tp.file.content %>\n' });
		const plan = await use('Templates/T.md');
		expect(plan.newText).toBe('# Kim in Notes\n');
		expect(text('Notes/Kim.md')).toBeNull();
		await service.apply(plan.change, 'k1', as());
		expect(text('Notes/Kim.md')).toBe('# Kim in Notes\n');
		expect(plugin.templater.files_with_pending_templates.has('Notes/Kim.md')).toBe(true);
		await service.undo(plan.change, 'k2', as());
		expect(text('Notes/Kim.md')).toBeNull();
	});

	it.each(['file.move', 'file.rename', 'file.create_new', 'file.cursor_append', 'system.multi_suggester', 'system.clipboard', 'hooks.on_all_templates_executed'])(
		'refuses a template that uses tp.%s, by name, before it acts', async (name) => {
			const { use, acted } = await setUp({ 'Templates/T.md': `<% tp.${name}('x') %>` });
			await expect(use('Templates/T.md')).rejects.toEqual(refusal('INVALID_ARGUMENT', `tp.${name}`));
			expect(acted).toEqual([]);
		});

	it('names what a template asks, with the choices, and then uses the answers', async () => {
		const { use, as, acted } = await setUp({
			'Templates/T.md': "<% tp.system.prompt('Title?') %>: <% tp.system.suggester((x) => x.name, [{ name: 'Tea', id: 1 }, { name: 'Milk', id: 2 }], false, 'Drink?').then((x) => x.id) %>",
		});
		await expect(use('Templates/T.md')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', recovery: { parameters: { field: 'operation.answers', question: 'Title?' } } });
		for (const answers of [{ 'Title?': 'A' }, { 'Title?': 'A', 'Drink?': 'Beer' }]) {
			await expect(use('Templates/T.md', as(), answers)).rejects.toMatchObject({ recovery: { parameters: { question: 'Drink?', choices: ['Tea', 'Milk'] } } });
		}
		expect((await use('Templates/T.md', as(), { 'Title?': 'A', 'Drink?': 'Milk' })).newText).toBe('A: 2');
		expect(acted).toEqual([]);
	});

	it.each([
		["vault.create('Oops.md', '')", 'create'],
		["vault.adapter.write('Oops.md', '')", 'write'],
		["fileManager.renameFile(tp.app.vault.getFileByPath('Templates/T.md'), 'Oops.md')", 'renameFile'],
	])('refuses a template that writes with tp.app.%s, even when it hides that', async (code, name) => {
		const { use, mock } = await setUp({ 'Templates/T.md': `<% (async () => { try { await tp.app.${code}; } catch { return 'hidden'; } })() %>` });
		await expect(use('Templates/T.md')).rejects.toEqual(refusal('INVALID_ARGUMENT', name));
		expect(mock.vault.getMarkdownFiles().map(({ path }) => path)).toEqual(['Templates/T.md']);
	});

	it('lets a template read the vault', async () => {
		const { use } = await setUp({ 'Templates/T.md': "<% tp.app.vault.read(tp.app.vault.getFileByPath('Data.md')) %>", 'Data.md': 'from a note' });
		expect((await use('Templates/T.md')).newText).toBe('from a note');
	});

	it('includes only notes from the templates folder', async () => {
		const files = { 'Templates/T.md': "<% tp.file.include('[[Templates/Part]]') %>", 'Templates/Part.md': '<% 1 + 1 %>', 'Templates/Bad.md': "<% tp.file.include('[[Agent]]') %>", 'Agent.md': '<% 6 * 7 %>' };
		const { use } = await setUp(files);
		expect((await use('Templates/T.md')).newText).toBe('2');
		await expect(use('Templates/Bad.md')).rejects.toEqual(refusal('INVALID_ARGUMENT', 'tp.file.include'));
	});

	it('runs nothing outside the templates folder, and nothing at all when none is set', async () => {
		await expect((await setUp({ 'Agent.md': '<% 1 %>' })).use('Agent.md')).rejects.toEqual(refusal('NOTE_NOT_FOUND', 'Templates'));
		await expect((await setUp({ 'Agent.md': '<% 1 %>' }, '/')).use('Agent.md')).rejects.toEqual(refusal('INTEGRATION_UNAVAILABLE', 'No template folder'));
	});

	it('keeps what a failing template says to itself', async () => {
		const { use } = await setUp({ 'Templates/T.md': "<% (() => { throw new Error('secret') })() %>" });
		await expect(use('Templates/T.md')).rejects.toEqual(expect.not.objectContaining({ message: expect.stringContaining('secret') as string }));
	});

	it('refuses a Templater it does not know, rather than run it unguarded', async () => {
		const { use, plugin } = await setUp({ 'Templates/T.md': 'x' });
		const { constructor: Known } = plugin.templater.functions_generator as unknown as { constructor: new (plugin: object) => { internal_functions: { modules_array: Record<string, unknown>[] } } };
		class Renamed extends Known {
			constructor(given: object) {
				super(given);
				delete this.internal_functions.modules_array[0]?.['generate_move'];
			}
		}
		Object.assign(plugin.templater, { functions_generator: new Renamed(plugin) });
		await expect(use('Templates/T.md')).rejects.toEqual(refusal('INTEGRATION_UNAVAILABLE', 'version of Templater'));
	});

	it('needs its switch, and the right to create even to plan', async () => {
		const { use, as } = await setUp({ 'Templates/T.md': 'x' });
		await expect(use('Templates/T.md', as(['changes']))).rejects.toEqual(refusal('FEATURE_DISABLED'));
		await expect(use('Templates/T.md', as(ALL, { scopes: ['vault:read'] }))).rejects.toEqual(refusal('PERMISSION_DENIED'));
	});
});

describe('the templates folder', () => {
	it('cannot be written by agents while templates are on, by any way in', async () => {
		const { service, plan, as } = await setUp({ 'Templates/T.md': 'safe', 'Agent.md': '<% 6 * 7 %>' });
		const denied = refusal('PERMISSION_DENIED', 'Templates');
		await expect(plan({ type: 'create_file', content: '<% 1 %>' }, 'templates/New.md')).rejects.toEqual(denied);
		await expect(plan({ type: 'replace_file', content: '<% 1 %>' }, 'Templates/T.md')).rejects.toEqual(denied);
		await expect(plan({ type: 'move_file', to_path: 'Templates/Agent.md' }, 'Agent.md')).rejects.toEqual(denied);

		const off = as(['changes', 'delete']);
		const early = await plan({ type: 'replace_file', content: '<% 1 %>' }, 'Templates/T.md', off);
		await expect(service.apply(early.change, 'k', as())).rejects.toEqual(denied);
		await service.apply(early.change, 'k', off);
		await expect(service.undo(early.change, 'u', as())).rejects.toEqual(denied);
		// The user still can.
		await service.undoAsUser(early.change);
	});
});

it('keeps Templater from running a note an agent creates, with templates off and Templater not listed as enabled', async () => {
	const { service, plan, as, plugin, mock } = await setUp({});
	Object.assign(mock, { plugins: { enabledPlugins: new Set(), plugins: { 'templater-obsidian': plugin } } });
	const held: boolean[] = [];
	const create = mock.vault.create.bind(mock.vault);
	mock.vault.create = async (path: string, text: string) => {
		held.push(plugin.templater.files_with_pending_templates.has(path));
		return create(path, text);
	};
	const off = as(['changes']);
	await service.apply((await plan({ type: 'create_file', content: '<% 6 * 7 %>' }, 'New.md', off)).change, 'k', off);
	expect(held).toEqual([true]);
});
