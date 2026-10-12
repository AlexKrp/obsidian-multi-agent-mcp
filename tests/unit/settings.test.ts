/**
 * The settings tab: the mapping between a control's value and what it stores.
 *
 * `docs/audit-repository.md` R-010. `src/settings.ts` was one of the few files no test
 * loaded, and its job is small but not trivial: a feature toggle is a member of one list
 * rather than its own stored key, so every control has to translate in both directions, and
 * a translation that is wrong in one direction writes a setting the loader cannot read back.
 *
 * The `obsidian` stub is the one `tests/unit/main.test.ts` already installs — `PluginSettingTab`
 * has to exist for `addSettingTab` to accept it, and nothing else of Obsidian is involved.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { App } from 'obsidian';

import { DEFAULT_SETTINGS, type PluginSettings } from '../../src/types.js';
import { FEATURE_TOGGLES, type FeatureId } from '../../src/toggles.js';
import { NO_DEPENDENCIES } from '../../src/core/dependencies.js';
import { createMockApp } from '../mocks/obsidian.js';

vi.mock('obsidian', () => ({
	Notice: class {
		constructor(readonly message: string) {}
	},
	PluginSettingTab: class {
		constructor(
			readonly app: unknown,
			readonly plugin: unknown,
		) {}
		add(): void {}
		hide(): void {}
		update(): void {}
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
			listenerHandle: () => null,
			dependencyStatus: () => NO_DEPENDENCIES,
			capabilities: () => ({
				api_version: 'v1',
				plugin_version: '0.0.0',
				core: [],
				features: FEATURE_TOGGLES.map((toggle) => ({
					id: toggle.id,
					label: toggle.label,
					enabled: false,
				})),
			}),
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
		getSettingDefinitions(): { type?: string; items?: { name?: string }[] }[];
		update(): void;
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

		// `docs/transport.md`'s hot-application rule: a settings UI that only persisted would
		// leave the API listening on the old address and report the new one.
		expect(plugin.plugin.settings.restEnabled).toBe(true);
		expect(plugin.saved.at(-1)?.restEnabled).toBe(true);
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
			'group',
		]);
		// The state row is the fix for the reference project's "plugin loaded, no server, no
		// explanation" failure, so its presence is asserted rather than assumed.
		expect(groups[1]?.items?.map((item) => item.name)).toContain('Server status');
	});
});
