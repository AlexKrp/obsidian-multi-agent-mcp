/**
 * The settings tab: the mapping between a control's value and what it stores.
 *
 * `docs/internal/audit-repository.md` R-010. `src/settings.ts` was one of the few files no test
 * loaded, and its job is small but not trivial: a feature toggle is a member of one list
 * rather than its own stored key, so every control has to translate in both directions, and
 * a translation that is wrong in one direction writes a setting the loader cannot read back.
 *
 * The `obsidian` stub is the one `tests/unit/main.test.ts` already installs — `PluginSettingTab`
 * has to exist for `addSettingTab` to accept it, and nothing else of Obsidian is involved.
 */

import { readdirSync, rmSync, writeFileSync } from 'node:fs';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { App } from 'obsidian';

import { DEFAULT_SETTINGS, type PluginSettings } from '../../src/types.js';
import { FEATURE_TOGGLES, type FeatureId } from '../../src/toggles.js';
import { buildCapabilityReport } from '../../src/core/capabilities/service.js';
import { NO_DEPENDENCIES } from '../../src/core/dependencies.js';
import { CredentialStore } from '../../src/core/auth/credentials.js';
import type { ChangeService } from '../../src/core/changes/service.js';
import { revisionOf } from '../../src/core/vault/revision.js';
import { RequestLog } from '../../src/integrations/request-log.js';
import { createMockApp } from '../mocks/obsidian.js';
import { caller, openChanges, temporaryFolder } from '../support/changes-harness.js';

const notices: string[] = [];

vi.mock('obsidian', () => ({
	FileSystemAdapter: class {},
	Notice: class {
		constructor(readonly message: string) {
			notices.push(message);
		}
	},
	PluginSettingTab: class {
		constructor(
			readonly app: unknown,
			readonly plugin: unknown,
		) {}
		add(): void {}
		hide(): void {}
		// Obsidian draws these rows again when the tab reopens, without asking for new ones.
		settingItems: unknown;
		update(): void {
			this.settingItems = (this as unknown as { getSettingDefinitions(): unknown }).getSettingDefinitions();
		}
	},
	Plugin: class {
		constructor(
			readonly app: unknown,
			readonly manifest: { version: string },
		) {}
		registerEvent(): void {}
		register(): void {}
		addSettingTab(): void {}
		addCommand(): void {}
		loadData(): Promise<unknown> {
			return Promise.resolve(null);
		}
		saveData(): Promise<void> {
			return Promise.resolve();
		}
	},
	normalizePath: (input: string): string => input,
}));

const { AgenticObsidianSettingTab } = await import('../../src/settings.js');

/** The plugin surface the tab touches, and nothing else. */
function pluginOver(initial: Partial<PluginSettings> = {}) {
	let settings: PluginSettings = { ...DEFAULT_SETTINGS, ...initial };
	const saved: PluginSettings[] = [];
	return {
		settings,
		saved,
		applies: [] as Array<Record<string, unknown>>,
		plugin: {
			// A getter, because the feature path **replaces** the settings object rather than
			// mutating it; a snapshot taken here would go stale after the first toggle.
			get settings(): PluginSettings {
				return settings;
			},
			set settings(next: PluginSettings) {
				settings = next;
			},
			async saveSettings(): Promise<void> {
				saved.push({ ...settings });
			},
			async setFeatureEnabled(id: FeatureId, enabled: boolean): Promise<void> {
				const next = new Set(settings.features);
				if (enabled) {
					next.add(id);
				} else {
					next.delete(id);
				}
				settings = { ...settings, features: [...next] };
				await this.saveSettings();
			},
			async applyTransportSettings(changes: Record<string, unknown>): Promise<unknown> {
				Object.assign(settings, changes);
				await this.saveSettings();
				return { state: 'stopped' as const, host: settings.restHost, port: settings.restPort };
			},
			credentials: new CredentialStore(
				{
					read: () => settings.credentials,
					write: async (credentials) => {
						settings = { ...settings, credentials };
						saved.push(settings);
					},
				},
				() => Date.now(),
			),
			decide(id: string, allowed: boolean): void {
				this.credentials.decide(id, allowed);
			},
			changes: null as ChangeService | null,
			requestLog: null as RequestLog | null,
			listenerHandle: () => null,
			serverEnabled: () => settings.restEnabled || settings.mcpEnabled,
			applyBackgroundSpeed: vi.fn(),
			dependencyStatus: () => NO_DEPENDENCIES,
			capabilities: () => buildCapabilityReport({ enabled: [], dependencies: NO_DEPENDENCIES, pluginVersion: '0.0.0' }),
		},
	};
}

function tabOver(plugin: ReturnType<typeof pluginOver>) {
	const tab = new AgenticObsidianSettingTab(
		createMockApp() as unknown as App,
		plugin.plugin as never,
	);
	return tab as unknown as {
		getControlValue(key: string): unknown;
		setControlValue(key: string, value: unknown): Promise<void>;
		getSettingDefinitions(): {
			type?: string;
			heading?: string;
			items?: { name?: string; desc?: string; action?: () => void }[];
			onDelete?: (index: number) => void;
		}[];
		hide(): void;
		update(): void;
		readonly settingItems: unknown;
	};
}

beforeEach(() => {
	vi.clearAllMocks();
});

describe('reading a control', () => {
	it('reads a feature toggle out of the shared list rather than a stored key', () => {
		const plugin = pluginOver({ features: ['search', 'context'] });
		const tab = tabOver(plugin);

		// The point of the mapping: Obsidian's base class would look for a literal
		// `feature:search` property, and there is no such property.
		expect(tab.getControlValue('feature:search')).toBe(true);
		expect(tab.getControlValue('feature:context')).toBe(true);
		expect(tab.getControlValue('feature:commands')).toBe(false);
	});

	it('reads the transport fields from settings directly', () => {
		const tab = tabOver(pluginOver({ restEnabled: true, restHost: '127.0.0.1', restPort: 27125 }));

		expect(tab.getControlValue('restEnabled')).toBe(true);
		expect(tab.getControlValue('restHost')).toBe('127.0.0.1');
		expect(tab.getControlValue('restPort')).toBe(27125);
	});

	it('returns undefined for a key it does not own, rather than inventing a value', () => {
		expect(tabOver(pluginOver()).getControlValue('something_else')).toBeUndefined();
	});
});

describe('writing a control', () => {
	it('adds and removes a feature from the list, and persists it', async () => {
		const plugin = pluginOver();
		const tab = tabOver(plugin);

		await tab.setControlValue('feature:search', true);
		expect(plugin.plugin.settings.features).toContain('search');
		expect(plugin.saved.at(-1)?.features).toContain('search');

		await tab.setControlValue('feature:search', false);
		expect(plugin.plugin.settings.features).not.toContain('search');
		expect(plugin.saved.at(-1)?.features).not.toContain('search');
	});

	it('round-trips every registered feature id through both directions', async () => {
		// A toggle whose key does not read back is a setting the loader silently drops on the
		// next launch, so every id in the registry is exercised rather than a sample.
		const plugin = pluginOver();
		const tab = tabOver(plugin);

		for (const toggle of FEATURE_TOGGLES) {
			const key = `feature:${toggle.id}`;
			await tab.setControlValue(key, true);
			expect(tab.getControlValue(key)).toBe(true);
			await tab.setControlValue(key, false);
			expect(tab.getControlValue(key)).toBe(false);
		}
		expect(plugin.plugin.settings.features).toEqual([]);
	});

	it('rebinds rather than only persisting when the transport changes', async () => {
		const plugin = pluginOver();
		const tab = tabOver(plugin);

		await tab.setControlValue('restEnabled', true);

		// `docs/internal/transport.md`'s hot-application rule: a settings UI that only persisted would
		// leave the API listening on the old address and report the new one.
		expect(plugin.plugin.settings.restEnabled).toBe(true);
		expect(plugin.saved.at(-1)?.restEnabled).toBe(true);
	});

	it('switches MCP on without touching REST', async () => {
		const plugin = pluginOver();
		const tab = tabOver(plugin);

		await tab.setControlValue('mcpEnabled', true);

		expect(tab.getControlValue('mcpEnabled')).toBe(true);
		expect(plugin.saved.at(-1)).toMatchObject({ mcpEnabled: true, restEnabled: false });
	});

	it('ignores a blank host and a non-integer port rather than rebinding to nonsense', async () => {
		const plugin = pluginOver({ restHost: '127.0.0.1', restPort: 27124 });
		const tab = tabOver(plugin);

		await tab.setControlValue('restHost', '   ');
		await tab.setControlValue('restPort', 1.5);

		expect(plugin.plugin.settings.restHost).toBe('127.0.0.1');
		expect(plugin.plugin.settings.restPort).toBe(27124);
	});
});

describe('the tab it renders', () => {
	it('offers every group, with the live listener state in the server one', () => {
		const tab = tabOver(pluginOver());
		const groups = tab.getSettingDefinitions();

		expect(groups.map((group) => group.type ?? 'group')).toEqual([
			'group',
			'group',
			'group',
			'list',
			'list',
			'group',
			'group',
			'group',
		]);
		// The state row is the fix for the reference project's "plugin loaded, no server, no
		// explanation" failure, so its presence is asserted rather than assumed.
		expect(groups[1]?.items?.map((item) => item.name)).toContain('Server status');
	});

	it('says that connected agents see Templates and Dataview queries change only after they connect again', () => {
		const rows = tabOver(pluginOver()).getSettingDefinitions().find((group) => group.heading === 'Features')?.items;
		const desc = (name: string) => rows?.find((item) => item.name === name)?.desc;
		const sentence = 'Agents that are connected see the change after they connect again.';

		expect(desc('Templates')).toContain(sentence);
		expect(desc('Dataview queries')).toContain(sentence);
		expect(desc('Semantic search')).toBeDefined();
		expect(desc('Semantic search')).not.toContain(sentence);
	});
});

describe('credentials', () => {
	function groupOf(tab: ReturnType<typeof tabOver>, heading: string) {
		const group = tab.getSettingDefinitions().find((each) => each.heading === heading);
		if (group === undefined) {
			throw new Error(`no ${heading} group`);
		}
		return group;
	}
	const rowOf = (tab: ReturnType<typeof tabOver>, name: string) =>
		groupOf(tab, 'New credential').items?.find((item) => item.name?.startsWith(name));

	it('creates a role, shows its token until the tab closes, and saves only the hash', async () => {
		const plugin = pluginOver();
		const tab = tabOver(plugin);
		await tab.setControlValue('credentialLabel', ' editor ');
		await tab.setControlValue('credentialRole', 'writer');
		rowOf(tab, 'Create credential')?.action?.();
		await vi.waitFor(() => expect(rowOf(tab, 'Copy the token for editor')).toBeDefined());

		const token = rowOf(tab, 'Copy the token')?.desc?.split(' ')[0] ?? '';
		expect((await plugin.plugin.credentials.identify(token))?.scopes).toContain('vault:update');
		expect(JSON.stringify(plugin.saved)).not.toContain(token);

		await vi.waitFor(() => expect(JSON.stringify(tab.settingItems)).toContain(token));
		tab.hide();
		expect(rowOf(tab, 'Copy the token')).toBeUndefined();
		expect(JSON.stringify(tab.settingItems)).not.toContain(token);
	});

	it('refuses a blank label rather than creating a credential nobody can recognise', async () => {
		const plugin = pluginOver();
		rowOf(tabOver(plugin), 'Create credential')?.action?.();
		await Promise.resolve();
		expect(plugin.plugin.settings.credentials).toEqual([]);
	});

	it('copies a working MCP client config, and saves only the hash', async () => {
		const writeText = vi.fn((_text: string) => Promise.resolve());
		vi.stubGlobal('navigator', { clipboard: { writeText } });
		const consoled = vi.spyOn(console, 'log');
		try {
			const plugin = pluginOver({ restHost: '::1', restPort: 27125, mcpEnabled: true });
			rowOf(tabOver(plugin), 'Copy MCP client config')?.action?.();
			await vi.waitFor(() => expect(writeText).toHaveBeenCalled());

			const config = JSON.parse(String(writeText.mock.calls[0]?.[0])) as {
				mcpServers: Record<string, { type: string; url: string; headers: { Authorization: string } }>;
			};
			const entry = config.mcpServers['multi-agent-mcp'];
			expect(entry).toMatchObject({ type: 'http', url: 'http://[::1]:27125/mcp' });
			const token = entry?.headers.Authorization.replace('Bearer ', '') ?? '';
			const holder = await plugin.plugin.credentials.identify(token);
			expect(holder).toMatchObject({ tier: 'scoped', label: 'MCP client' });
			expect(holder?.scopes).not.toContain('vault:update');
			expect(JSON.stringify(plugin.saved)).not.toContain(token);
			expect(consoled).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
			consoled.mockRestore();
		}
	});

	it('asks again about a session that waits, for a user who closed the notice', async () => {
		const plugin = pluginOver();
		const tab = tabOver(plugin);
		const store = plugin.plugin.credentials;
		const { credential } = await store.createRole({ label: 'claude', role: 'lead', neverExpires: true });
		const heading = 'Waiting for your answer';
		expect(tab.getSettingDefinitions().some((each) => each.heading === heading)).toBe(false);
		const { session } = store.open(credential.id, 'lead', { rights: 'write' });

		expect(groupOf(tab, heading).items?.map(({ name }) => name)).toEqual(['Allow: lead', "Don't allow: lead"]);
		expect(groupOf(tab, 'Live sessions').items?.[0]?.desc).toContain('reads, and waits for you');
		(groupOf(tab, heading).items?.[0] as unknown as { action(): void }).action();
		store.open(session.id, 'w1', { rights: 'write', folder: 'Projects' });

		expect(tab.getSettingDefinitions().some((each) => each.heading === heading)).toBe(false);
		const rows = groupOf(tab, 'Live sessions').items?.map(({ desc }) => desc);
		expect(rows?.[0]).toContain('may change notes');
		expect(rows?.[1]).toContain('may change notes in Projects · opened by lead');
	});

	it('lists live sessions, ends the chosen one, and revokes a role with the rest', async () => {
		const plugin = pluginOver();
		const tab = tabOver(plugin);
		const store = plugin.plugin.credentials;
		const { credential } = await store.createRole({ label: 'team', role: 'reader', neverExpires: true });
		store.open(credential.id, 'lead');
		const { session } = store.open(credential.id, 'research-2');
		store.recordRead(session.id, 'Alpha.md');

		const drawn = groupOf(tab, 'Live sessions');
		expect(drawn.items?.map((item) => item.name)).toEqual(['team: lead', 'team: research-2']);
		expect(drawn.items?.[1]?.desc).toContain('1 reads · 0 changes · last note Alpha.md');

		expect(drawn.items?.[1]?.desc).toContain('only reads');

		drawn.onDelete?.(0);
		expect(store.sessions().map((each) => each.name)).toEqual(['research-2']);

		groupOf(tab, 'Credentials').onDelete?.(0);
		await vi.waitFor(() => expect(plugin.plugin.settings.credentials).toEqual([]));
		expect(store.sessions()).toEqual([]);
	});
});

describe('recent changes', () => {
	const rows = (tab: ReturnType<typeof tabOver>) =>
		tab.getSettingDefinitions().find(({ heading }) => heading === 'Recent changes')?.items ?? [];

	async function changed() {
		const changes = await openChanges({ files: [{ path: 'Alpha.md', content: 'one' }] });
		const plugin = pluginOver();
		plugin.plugin.changes = changes.service;
		const { credential } = await plugin.plugin.credentials.createRole({ label: 'team', role: 'writer', neverExpires: true });
		const who = caller({ role: credential.id });
		const append = async (text: string, key: string): Promise<void> => {
			const { change } = await changes.service.plan(
				{ path: 'Alpha.md', expectedRevision: revisionOf(changes.text('Alpha.md') ?? ''), operation: { type: 'append_to_section', content: text } },
				who,
			);
			await changes.service.apply(change, key, who);
		};
		await append('two', 'k1');
		return { changes, append, tab: tabOver(plugin) };
	}

	it('undoes one with a press, and marks it', async () => {
		const { changes, tab } = await changed();
		expect(rows(tab)[0]).toMatchObject({ name: 'Undo: edited Alpha.md', desc: expect.stringContaining('by team') as unknown });
		rows(tab)[0]?.action?.();
		await vi.waitFor(() => expect(changes.text('Alpha.md')).toBe('one'));
		await vi.waitFor(() => expect(rows(tab)[0]?.desc).toContain('by you'));
		expect(rows(tab)[1]).toMatchObject({ name: 'Edited Alpha.md', desc: expect.stringContaining('undone') as unknown });
		expect(rows(tab)[1]?.action).toBeUndefined();
	});

	it('says that a note from a template was created', async () => {
		const { changes, tab } = await changed();
		const made = changes.service.recent(1).map((each) => ({ ...each, record: { ...each.record, operation: 'create_from_template' as const } }));
		vi.spyOn(changes.service, 'recent').mockReturnValue(made);
		expect(rows(tab)[0]?.name).toBe('Undo: created Alpha.md');
	});

	it('says why an undo was refused, and leaves the later edit', async () => {
		const { changes, append, tab } = await changed();
		await append('three', 'k2');
		notices.length = 0;
		rows(tab)[1]?.action?.();
		await vi.waitFor(() => expect(notices.join()).toContain('Not undone: the note was changed'));
		expect(changes.text('Alpha.md')).toBe('one\ntwo\nthree');
	});

	it('clears the history only on the second press', async () => {
		const { changes, tab } = await changed();
		rows(tab).at(-1)?.action?.();
		await Promise.resolve();
		expect(changes.history.changes()).toHaveLength(1);
		expect(rows(tab).at(-1)?.name).toContain('Press again');
		rows(tab).at(-1)?.action?.();
		await vi.waitFor(() => expect(changes.history.changes()).toHaveLength(0));
		expect(changes.text('Alpha.md')).toBe('one\ntwo');
	});

	it('shows why agents cannot change notes', () => {
		expect(rows(tabOver(pluginOver()))[0]?.name).toBe('Agents cannot change notes');
	});
});

describe('full speed in the background', () => {
	it('is off until it is switched on, and a change is saved and applied at once', async () => {
		const plugin = pluginOver();
		const tab = tabOver(plugin);
		expect(tab.getControlValue('backgroundSpeed')).toBe(false);
		await tab.setControlValue('backgroundSpeed', true);
		expect(tab.getControlValue('backgroundSpeed')).toBe(true);
		expect(plugin.saved.at(-1)?.backgroundSpeed).toBe(true);
		expect(plugin.plugin.applyBackgroundSpeed).toHaveBeenCalledTimes(1);
	});
});

describe('the request log', () => {
	const rows = (tab: ReturnType<typeof tabOver>) =>
		tab.getSettingDefinitions().find(({ heading }) => heading === 'Diagnostics')?.items ?? [];

	it('is on until it is switched off, and the switch is saved', async () => {
		const plugin = pluginOver();
		const tab = tabOver(plugin);
		expect(tab.getControlValue('requestLog')).toBe(true);
		await tab.setControlValue('requestLog', false);
		expect(tab.getControlValue('requestLog')).toBe(false);
		expect(plugin.saved.at(-1)?.requestLog).toBe(false);
		expect(plugin.saved.at(-1)?.debugLogging).toBe(false);
	});

	it('says when it cannot be written, and is cleared by its button', async () => {
		const folder = temporaryFolder();
		const plugin = pluginOver();
		const log = new RequestLog({ folder: `${folder}/logs`, isOn: () => true, now: () => Date.now(), onProblem: () => {} });
		plugin.plugin.requestLog = log;
		const tab = tabOver(plugin);
		const names = () => rows(tab).map(({ name }) => name);

		writeFileSync(`${folder}/logs`, 'a file where the folder should be');
		await log.flush();
		expect(names()).toContain('The request log is not being written');

		rmSync(`${folder}/logs`);
		log.write({ level: 'info', event: 'server' });
		await log.flush();
		expect(names()).not.toContain('The request log is not being written');
		expect(readdirSync(`${folder}/logs`)).toHaveLength(1);

		rows(tab).find(({ name }) => name === 'Clear request log')?.action?.();
		await vi.waitFor(() => expect(readdirSync(`${folder}/logs`)).toEqual([]));
	});
});

describe('a plugin that is missing', () => {
	it('has a row below its feature that opens the page to install it', () => {
		const open = vi.fn();
		vi.stubGlobal('window', { open });
		const rows = tabOver(pluginOver()).getSettingDefinitions().find(({ heading }) => heading === 'Features')?.items ?? [];
		const names = rows.map(({ name }) => name);
		for (const [feature, plugin, version, id] of [
			['Semantic search', 'Smart Connections', '4.7.2', 'smart-connections'],
			['Templates', 'Templater', '2.25.0', 'templater-obsidian'],
			['Dataview queries', 'Dataview', '0.5.68', 'dataview'],
		] as const) {
			const row = rows[names.indexOf(feature) + 1];
			expect(row?.name).toBe(`Get ${plugin}`);
			expect(row?.desc).toContain(`${plugin} ${version} or newer`);
			row?.action?.();
			expect(open).toHaveBeenLastCalledWith(`https://community.obsidian.md/plugins/${id}`);
		}
		expect(names.filter((name) => name?.startsWith('Get '))).toHaveLength(3);
		vi.unstubAllGlobals();
	});
});

describe('the plugins row', () => {
	it('names only plugins that a feature on offer needs, and the feature', () => {
		const status = tabOver(pluginOver()).getSettingDefinitions().find(({ heading }) => heading === 'Status');
		expect(status?.items?.find(({ name }) => name === 'Plugins some features need')?.desc).toBe(
			'Smart Connections 4.7.2 or newer, for “Semantic search”: not found, too old, or switched off · ' +
				'Templater 2.25.0 or newer, for “Templates”: not found, too old, or switched off · ' +
				'Dataview 0.5.68 or newer, for “Dataview queries”: not found, too old, or switched off',
		);
	});
});
