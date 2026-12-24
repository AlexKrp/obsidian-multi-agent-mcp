/**
 * The composition root: the only file that wires the app to a real vault.
 *
 * `docs/audit-repository.md` R-010 records that nothing loaded `src/main.ts`, so
 * the plugin's lifecycle — the vault-revision subscription of R-001, the settings
 * tab, and the listener's `register()` teardown — was the one part of the
 * repository a green suite said nothing about. This file is the smallest thing
 * that makes that part observable.
 *
 * ## What it does and does not prove
 *
 * It proves **the plugin subscribes**: that `onload` registers a handler for each
 * of the four vault change events, and that firing one reaches that handler. That
 * is the wiring, and the wiring is what was missing.
 *
 * It does not re-test what is already tested one layer down. `createVaultRevision`
 * advancing is `tests/unit/runtime.test.ts`; a revision change dropping cache
 * entries is `tests/unit/search-cache.test.ts`. Re-asserting those here would be
 * asserting copies of them.
 *
 * ## Why `obsidian` is mocked inline
 *
 * `src/main.ts` imports `Plugin` and `Notice`, and `src/settings.ts` imports
 * `PluginSettingTab` — a base class that only has to exist for `addSettingTab` to
 * accept it. The real `obsidian` package ships types, not a runtime, so the module
 * is stubbed here rather than aliased in `vitest.config.ts`: one file needs it, and
 * a global alias would change how every other test resolves it. `vi.mock` is
 * hoisted above the import below, which is why a plain static import is correct.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { App } from 'obsidian';

import {
	createMockApp,
	emitVaultEvent,
	vaultSubscribers,
	type MockAbstractFile,
	type MockApp,
} from '../mocks/obsidian.js';

/** What one loaded plugin recorded. Shared by the stub below and the assertions. */
const registrations = {
	events: [] as unknown[],
	cleanups: [] as Array<() => void>,
	commands: [] as unknown[],
	settingTabs: [] as unknown[],
};

vi.mock('obsidian', () => ({
	Notice: class {
		constructor(readonly message: string) {}
	},
	Plugin: class {
		// The real base class assigns `app` and `manifest` from its constructor arguments;
		// without that, `onload` reads `undefined` on its first line.
		constructor(
			readonly app: unknown,
			readonly manifest: { version: string },
		) {}
		registerEvent(ref: unknown): void {
			registrations.events.push(ref);
		}
		register(cleanup: () => void): void {
			registrations.cleanups.push(cleanup);
		}
		addSettingTab(tab: unknown): void {
			registrations.settingTabs.push(tab);
		}
		addCommand(command: unknown): void {
			registrations.commands.push(command);
		}
		loadData(): Promise<unknown> {
			return Promise.resolve(null);
		}
		saveData(): Promise<void> {
			return Promise.resolve();
		}
	},
	PluginSettingTab: class {
		constructor(
			readonly app: unknown,
			readonly plugin: unknown,
		) {}
		add(): void {}
		hide(): void {}
	},
	// `src/main.ts` imports `src/integrations/obsidian-path.ts` for `obsidianNormalise`,
	// so the module must resolve even though no assertion here is about path shape —
	// `tests/unit/paths.test.ts` covers that, through an injected normaliser.
	normalizePath: (input: string): string =>
		input
			.replace(/\\/g, '/')
			.replace(/\/{2,}/g, '/')
			.replace(/^\/|\/$/g, '')
			.trim(),
}));

/** Every handle the fake bind returned, so a rebind can be counted without opening a socket. */
const handles: Array<{ readonly stop: ReturnType<typeof vi.fn> }> = [];

vi.mock('../../src/adapters/http/listener.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../src/adapters/http/listener.js')>()),
	startListener: () => {
		const handle = {
			stop: vi.fn(),
			status: () => ({ state: 'listening', host: '127.0.0.1', port: 27131 }),
			subscribe: () => () => {},
		};
		handles.push(handle);
		return Promise.resolve(handle);
	},
}));

const { default: AgenticObsidianPlugin } = await import('../../src/main.js');

/** The four vault events `onload` must subscribe to, per R-001. */
const VAULT_EVENTS = ['create', 'modify', 'delete', 'rename'] as const;

const MANIFEST = {
	id: 'agentic-obsidian-api',
	name: 'Agentic Obsidian',
	version: '0.0.0',
	minAppVersion: '1.13.0',
	author: 'Agentic Obsidian',
	description: '',
	isDesktopOnly: true,
};

const ALPHA = { path: 'Alpha.md', content: '# Alpha\n' };

interface LoadedPlugin {
	onload(): Promise<void>;
	applyTransportSettings(changes: { readonly restEnabled?: boolean }): Promise<unknown>;
	/** `listener` is private on the class; this is the lifecycle fact under test. */
	listener: unknown;
}

async function load(mockApp: MockApp): Promise<LoadedPlugin> {
	const plugin = new AgenticObsidianPlugin(mockApp as unknown as App, MANIFEST);
	await plugin.onload();
	return plugin as unknown as LoadedPlugin;
}

function alphaFile(mockApp: MockApp): MockAbstractFile {
	const file = mockApp.vault.getFileByPath('Alpha.md');
	if (file === null) {
		throw new Error('fixture did not create Alpha.md');
	}
	return file;
}

beforeEach(() => {
	registrations.events.length = 0;
	registrations.cleanups.length = 0;
	registrations.commands.length = 0;
	registrations.settingTabs.length = 0;
	handles.length = 0;
});

describe('the composition root', () => {
	it('subscribes to every vault change event, which is the whole invalidation mechanism', async () => {
		const mockApp = createMockApp({ files: [ALPHA] });
		await load(mockApp);

		// R-001: `bump` existed and was tested, with no production caller, so the revision
		// stayed at 1 for the life of the process and the cache never pruned. A missing name
		// here is that defect returning.
		for (const event of VAULT_EVENTS) {
			expect(vaultSubscribers(mockApp.vault, event)).toBe(1);
		}
	});

	it('fires the registered handler, so a vault change reaches the revision', async () => {
		const mockApp = createMockApp({ files: [ALPHA] });
		await load(mockApp);
		const file = alphaFile(mockApp);

		// One handler per event name. The count `emit` returns is what proves a subscriber
		// ran, rather than asserting on a callback the harness has no handle on.
		expect(emitVaultEvent(mockApp.vault, 'modify', file)).toBe(1);
		expect(emitVaultEvent(mockApp.vault, 'create', file)).toBe(1);
		expect(emitVaultEvent(mockApp.vault, 'delete', file)).toBe(1);
		expect(emitVaultEvent(mockApp.vault, 'rename', file, 'Old.md')).toBe(1);

		// An event nobody subscribed to reaches nobody — the bus is not a catch-all.
		expect(emitVaultEvent(mockApp.vault, 'resolve', file)).toBe(0);
	});

	it('registers teardown through Obsidian, so no unload path has to be remembered', async () => {
		const mockApp = createMockApp();
		await load(mockApp);

		// Four vault events through `registerEvent`, and the settings tab and commands
		// through their own Obsidian-owned registration. This is what makes the missing
		// `onunload` in `src/main.ts` correct rather than forgotten.
		expect(registrations.events).toHaveLength(VAULT_EVENTS.length);
		expect(registrations.settingTabs).toHaveLength(1);
		expect(registrations.commands.length).toBeGreaterThan(0);
	});

	it('registers the listener teardown once, however many times it is rebound', async () => {
		// `docs/audit-obsidian-api.md` OBS-API-003 and OBS-API-004, one edit. Registered inside
		// `startListener`, it landed after the `await` it depends on — so an unload inside that
		// window leaves the port held and the next load reports `PORT_IN_USE` against itself —
		// and it accumulated one closure per rebind.
		const mockApp = createMockApp();
		const plugin = await load(mockApp);

		expect(registrations.cleanups).toHaveLength(1);

		// The transport must be **on**: `startListener` returns early when it is off, so a rebind
		// with it off never reaches the code that used to register a second callback.
		await plugin.applyTransportSettings({ restEnabled: true });
		await plugin.applyTransportSettings({ restEnabled: true });

		expect(handles).toHaveLength(2);
		expect(registrations.cleanups).toHaveLength(1);

		// And the one callback stops the listener that is live now, not the one it was
		// registered beside.
		expect(handles[1]?.stop).not.toHaveBeenCalled();
		registrations.cleanups[0]?.();
		expect(handles[1]?.stop).toHaveBeenCalledTimes(1);
	});

	it('binds nothing on load while the transport is switched off', async () => {
		const mockApp = createMockApp();
		const plugin = await load(mockApp);

		// `restEnabled` defaults to false (`src/types.ts`), which is the only reason R-004's
		// anonymous read surface is not open by default. A load must not bind a socket on
		// its own; if it tried, `startListener` would run against the real `serve` here.
		expect(plugin.listener).toBeNull();
	});
});