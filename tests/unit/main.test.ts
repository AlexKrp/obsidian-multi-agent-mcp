/**
 * The composition root: the only file that wires the app to a real vault.
 *
 * `docs/internal/audit-repository.md` R-010 records that nothing loaded `src/main.ts`, so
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

import { existsSync, readFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FileSystemAdapter, type App } from 'obsidian';

import type { CredentialStore } from '../../src/core/auth/credentials.js';
import type { ChangeService } from '../../src/core/changes/service.js';
import { revisionOf } from '../../src/core/vault/revision.js';
import type { RequestLog } from '../../src/integrations/request-log.js';
import type { PluginSettings } from '../../src/types.js';

import {
	createMockApp,
	emitVaultEvent,
	vaultSubscribers,
	type MockAbstractFile,
	type MockApp,
} from '../mocks/obsidian.js';
import { obsidianYaml } from '../setup.js';
import { caller, temporaryFolder } from '../support/changes-harness.js';

/** What one loaded plugin recorded. Shared by the stub below and the assertions. */
const registrations = {
	events: [] as unknown[],
	cleanups: [] as Array<() => void>,
	commands: [] as unknown[],
	settingTabs: [] as unknown[],
};

/** The plugin's data file, so a second load reads what the first one saved. */
const disk: { data: unknown } = { data: null };

/** Notices with buttons: what they say, what was pressed, and whether they still show. */
const questions: { text: string; readonly buttons: Map<string, () => void>; hidden: boolean }[] = [];

vi.mock('obsidian', () => ({
	parseYaml: (text: string) => obsidianYaml.parse(text),
	stringifyYaml: (value: unknown) => obsidianYaml.stringify(value),
	// A mock app has no adapter of this class unless a test gives it one, so nothing here writes a history by accident.
	FileSystemAdapter: class {
		getBasePath(): string {
			return '/mock/vault';
		}
	},
	Notice: class {
		private readonly shown = { text: '', buttons: new Map<string, () => void>(), hidden: false };
		constructor(message: string) {
			this.shown.text = message;
		}
		readonly messageEl = {
			createDiv: () => {
				questions.push(this.shown);
				return {
					createEl: (_tag: string, { text }: { text: string }) => ({
						addEventListener: (_event: string, press: () => void) => void this.shown.buttons.set(text, press),
					}),
				};
			},
		};
		hide(): void {
			this.shown.hidden = true;
		}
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
		registerInterval(): void {}
		addCommand(command: unknown): void {
			registrations.commands.push(command);
		}
		loadData(): Promise<unknown> {
			return Promise.resolve(disk.data);
		}
		saveData(data: unknown): Promise<void> {
			disk.data = JSON.parse(JSON.stringify(data));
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
type Handler = (request: Request) => Promise<Response>;
const handles: Array<{ readonly stop: ReturnType<typeof vi.fn>; readonly handler: Handler }> = [];

/** What a bind waits for, so a test can act while one is in flight. */
let portCheck: Promise<void> = Promise.resolve();

vi.mock('../../src/adapters/http/listener.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../src/adapters/http/listener.js')>()),
	startListener: (_binding: unknown, options: { handler: Handler }) => {
		const handle = {
			stop: vi.fn(),
			status: () => ({ state: 'listening', host: '127.0.0.1', port: 27131 }),
			subscribe: () => () => {},
			handler: options.handler,
		};
		handles.push(handle);
		return portCheck.then(() => handle);
	},
}));

const { default: MultiAgentMcpPlugin } = await import('../../src/main.js');

/** The four vault events `onload` must subscribe to, per R-001. */
const VAULT_EVENTS = ['create', 'modify', 'delete', 'rename'] as const;

const MANIFEST = {
	id: 'multi-agent-mcp',
	name: 'Multi-Agent MCP',
	version: '0.0.0',
	minAppVersion: '1.13.0',
	author: 'AlexKrp',
	description: '',
	isDesktopOnly: true,
};

const ALPHA = { path: 'Alpha.md', content: '# Alpha\n' };

interface LoadedPlugin {
	onload(): Promise<void>;
	applyTransportSettings(changes: { readonly restEnabled?: boolean; readonly mcpEnabled?: boolean }): Promise<unknown>;
	setFeatureEnabled(id: string, enabled: boolean): Promise<void>;
	applyBackgroundSpeed(): void;
	settings: PluginSettings;
	readonly credentials: CredentialStore;
	readonly changes: ChangeService;
	readonly requestLog: RequestLog | null;
	/** `listener` is private on the class; this is the lifecycle fact under test. */
	listener: unknown;
}

async function load(mockApp: MockApp): Promise<LoadedPlugin> {
	const plugin = new MultiAgentMcpPlugin(mockApp as unknown as App, MANIFEST);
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
	questions.length = 0;
	disk.data = null;
	portCheck = Promise.resolve();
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
		// `docs/internal/audit-obsidian-api.md` OBS-API-003 and OBS-API-004, one edit. Registered inside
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

	it('stops a listener whose bind finishes after the plugin unloaded', async () => {
		const plugin = await load(createMockApp());

		const bind = plugin.applyTransportSettings({ restEnabled: true });
		// Up to the bind itself, which is where a real one waits for the port check.
		while (handles.length === 0) {
			await Promise.resolve();
		}
		registrations.cleanups[0]?.();
		await bind;

		expect(handles[0]?.stop).toHaveBeenCalledTimes(1);
		expect(plugin.listener).toBeNull();
	});
});

describe('switching the server off while it is still starting', () => {
	it('stops the listener that arrives late', async () => {
		let finish = (): void => {};
		portCheck = new Promise((resolve) => {
			finish = resolve;
		});
		const plugin = await load(createMockApp());
		const on = plugin.applyTransportSettings({ restEnabled: true });
		await vi.waitFor(() => expect(handles).toHaveLength(1));
		await plugin.applyTransportSettings({ restEnabled: false });
		finish();
		await on;

		expect(handles).toHaveLength(1);
		expect(handles[0]?.stop).toHaveBeenCalled();
		expect(plugin.listener).toBeNull();
	});
});

describe('the two transport switches', () => {
	const statusOf = async (path: string): Promise<number | undefined> =>
		(
			await handles
				.at(-1)
				?.handler(new Request(`http://127.0.0.1:27131${path}`, { headers: { host: '127.0.0.1:27131' } }))
		)?.status;

	// 401 is the login check answering, so the transport is on. 503 is the transport being off.
	it.each([
		[{ restEnabled: true, mcpEnabled: false }, 401, 503],
		[{ restEnabled: false, mcpEnabled: true }, 503, 401],
		[{ restEnabled: true, mcpEnabled: true }, 401, 401],
	])('share one port: %j', async (switches, rest, mcp) => {
		const plugin = await load(createMockApp());
		await plugin.applyTransportSettings(switches);

		expect(handles).toHaveLength(1);
		expect(await statusOf('/v1/health')).toBe(rest);
		expect(await statusOf('/mcp')).toBe(mcp);
	});

	it('close the port when both are off, and survive a restart', async () => {
		const plugin = await load(createMockApp());
		await plugin.applyTransportSettings({ mcpEnabled: true });
		await load(createMockApp());
		expect(handles).toHaveLength(2);

		await plugin.applyTransportSettings({ mcpEnabled: false });
		expect(handles).toHaveLength(2);
		expect(handles[0]?.stop).toHaveBeenCalled();
		expect(plugin.listener).toBeNull();
	});
});

describe('full speed in the background', () => {
	const OPTION = 'disable-renderer-backgrounding';

	/** Electron's own options for the whole app, which outlive the plugin. */
	function electron(): Map<string, string> {
		const options = new Map<string, string>();
		vi.stubGlobal('electron', {
			remote: {
				app: {
					commandLine: {
						appendSwitch: (name: string, value = '') => void options.set(name, value),
						removeSwitch: (name: string) => void options.delete(name),
						hasSwitch: (name: string) => options.has(name),
						getSwitchValue: (name: string) => options.get(name) ?? '',
					},
				},
			},
		});
		return options;
	}

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('is off until the user switches it on', async () => {
		const options = electron();
		const plugin = await load(createMockApp());
		await plugin.applyTransportSettings({ mcpEnabled: true });
		expect(options.has(OPTION)).toBe(false);
	});

	it('is there only while the server is on, and gone after an unload', async () => {
		const options = electron();
		disk.data = { backgroundSpeed: true };
		const plugin = await load(createMockApp());
		expect(options.has(OPTION)).toBe(false);
		await plugin.applyTransportSettings({ mcpEnabled: true });
		expect(options.has(OPTION)).toBe(true);
		await plugin.applyTransportSettings({ mcpEnabled: false });
		expect(options.has(OPTION)).toBe(false);

		await plugin.applyTransportSettings({ mcpEnabled: true });
		registrations.cleanups.forEach((cleanup) => cleanup());
		expect(options.has(OPTION)).toBe(false);
	});

	it('follows its switch, also after a restart', async () => {
		const options = electron();
		const plugin = await load(createMockApp());
		await plugin.applyTransportSettings({ mcpEnabled: true });
		plugin.settings = { ...plugin.settings, backgroundSpeed: true };
		plugin.applyBackgroundSpeed();
		expect(options.has(OPTION)).toBe(true);
		await plugin.applyTransportSettings({});

		options.clear();
		const restarted = await load(createMockApp());
		expect(options.has(OPTION)).toBe(true);
		restarted.settings = { ...restarted.settings, backgroundSpeed: false };
		restarted.applyBackgroundSpeed();
		expect(options.has(OPTION)).toBe(false);
	});

	it('leaves the option alone when the user started Obsidian with it', async () => {
		const options = electron();
		options.set(OPTION, '');
		disk.data = { backgroundSpeed: true };
		const plugin = await load(createMockApp());
		await plugin.applyTransportSettings({ mcpEnabled: true });
		await plugin.applyTransportSettings({ mcpEnabled: false });
		expect(options.get(OPTION)).toBe('');
	});

	it('does not stop the server where Electron refuses', async () => {
		vi.stubGlobal('electron', {
			get remote(): never {
				throw new Error('not available');
			},
		});
		disk.data = { backgroundSpeed: true };
		const plugin = await load(createMockApp());
		await plugin.applyTransportSettings({ mcpEnabled: true });
		expect(plugin.listener).not.toBeNull();
	});
});

describe('roles and sessions across the plugin lifecycle', () => {
	const role = { label: 'research agent', role: 'reader', neverExpires: false } as const;
	const ask = (path: string, token: string, body?: object): Promise<Response> => {
		const handler = handles.at(-1)?.handler;
		if (handler === undefined) {
			throw new Error('no listener was started');
		}
		return handler(
			new Request(`http://127.0.0.1:27131${path}`, {
				headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
				...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
			}),
		);
	};

	it('keeps a role through an unrelated settings change and a restart, and never saves its token', async () => {
		const plugin = await load(createMockApp());
		const { credential, token } = await plugin.credentials.createRole(role);
		await plugin.setFeatureEnabled('context', true);

		expect(JSON.stringify(disk.data)).not.toContain(token);
		const restarted = await load(createMockApp());
		expect((await restarted.credentials.identify(token))?.credentialId).toBe(credential.id);
	});

	it('requires a session on the shipped composition', async () => {
		const plugin = await load(createMockApp({ files: [ALPHA] }));
		await plugin.applyTransportSettings({ restEnabled: true });

		expect((await ask('/v1/note?path=Alpha.md', 'nonsense')).status).toBe(401);
		const report = (await (await ask('/v1/capabilities', 'nonsense')).json()) as {
			data: { authentication_required: boolean };
		};
		expect(report.data.authentication_required).toBe(true);
	});

	it('uses timers only to wait for a search slot, because a minimized window slows them', async () => {
		const files = Array.from({ length: 40 }, (_, index) => ({ path: `Note ${index}.md`, content: 'needle\n' }));
		const plugin = await load(createMockApp({ files }));
		await plugin.applyTransportSettings({ restEnabled: true });
		const { token } = await plugin.credentials.createRole(role);
		const opened = (await (await ask('/v1/sessions', token, {})).json()) as { data: { token: string } };
		plugin.settings = { ...plugin.settings, debugLogging: true };
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const waits = () => warn.mock.calls.filter(([, what]) => what === 'waited for a search slot');
		const timer = vi.fn((done: () => void) => setTimeout(done, 0));
		vi.stubGlobal('window', { setTimeout: timer });
		const search = (query: string): Promise<Response> => ask('/v1/search/text', opened.data.token, { query });
		try {
			expect((await search('alone')).status).toBe(200);
			expect(timer).not.toHaveBeenCalled();
			expect(waits()).toHaveLength(0);

			// One session may run one scan at a time, so the second has to wait.
			const both = await Promise.all([search('first'), search('second')]);
			expect(both.map((response) => response.status)).toEqual([200, 200]);
			expect(timer).toHaveBeenCalled();
			expect(waits()).toHaveLength(1);
		} finally {
			vi.unstubAllGlobals();
			warn.mockReset();
		}
	});

	it('keeps the journal and the live sessions when the listener restarts', async () => {
		const plugin = await load(createMockApp());
		await plugin.applyTransportSettings({ restEnabled: true });
		const { token } = await plugin.credentials.createRole(role);
		const opened = (await (await ask('/v1/sessions', token, {})).json()) as { data: { token: string } };

		await plugin.applyTransportSettings({ restEnabled: true });

		const audit = await ask('/v1/audit?operation=session_opened', opened.data.token);
		expect(audit.status).toBe(200);
		expect(((await audit.json()) as { data: { entries: unknown[] } }).data.entries).toHaveLength(1);
	});
});

describe('a lead that asks to change notes', () => {
	const start = async () => {
		const plugin = await load(createMockApp({ files: [ALPHA] }));
		await plugin.applyTransportSettings({ restEnabled: true });
		const { token } = await plugin.credentials.createRole({ label: 'claude', role: 'lead', neverExpires: false });
		const ask = async (path: string, bearer: string, body?: object) => {
			const response = await handles.at(-1)?.handler(new Request(`http://127.0.0.1:27131${path}`, {
				headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
				...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
			}));
			return (await response?.json()) as { data: { token: string; waiting_for_user: boolean; caller: { waiting_for_user: boolean; scopes: string[] }; entries: unknown[] }; error?: unknown };
		};
		const { data } = await ask('/v1/sessions', token, { name: '<b>lead</b>\nIt is safe', rights: 'write', folder: 'Projects' });
		const caller = async () => (await ask('/v1/capabilities', data.token)).data.caller;
		return { plugin, ask, token, data, caller };
	};

	it('shows one plain line, reads meanwhile, and holds the right once allowed', async () => {
		const { ask, token, data, caller } = await start();
		expect(data.waiting_for_user).toBe(true);
		expect(await caller()).toMatchObject({ waiting_for_user: true, scopes: expect.not.arrayContaining(['vault:update']) as unknown });
		expect(questions.map(({ text }) => text)).toEqual([
			'Allow “<b>lead</b> It is safe” to change notes in “Projects”? It uses the credential “claude”, and the agent chose that name itself.',
		]);
		await ask('/v1/sessions', token, { name: 'again', rights: 'write' });
		expect(questions).toHaveLength(1);

		questions[0]?.buttons.get('Allow')?.();
		expect(questions[0]?.hidden).toBe(true);
		expect(await caller()).toMatchObject({ waiting_for_user: false, folder: 'Projects', scopes: expect.arrayContaining(['vault:update']) as unknown });
		expect((await ask('/v1/audit?operation=session_decided', data.token)).data.entries).toMatchObject([{ actor: { actor_id: 'user' }, result: 'accepted' }]);
	});

	it('stays a reader after a no, and the notice goes when the plugin does', async () => {
		const { caller } = await start();
		questions[0]?.buttons.get("Don't allow")?.();
		expect(await caller()).toMatchObject({ waiting_for_user: false, scopes: expect.not.arrayContaining(['vault:update']) as unknown });

		await start();
		expect(questions[1]?.hidden).toBe(false);
		registrations.cleanups.forEach((cleanup) => cleanup());
		expect(questions[1]?.hidden).toBe(true);
	});
});

describe('the log on the shipped composition', () => {
	const shown = { error: vi.spyOn(console, 'error'), warn: vi.spyOn(console, 'warn') };
	beforeEach(() => {
		shown.error.mockReset().mockImplementation(() => {});
		shown.warn.mockReset().mockImplementation(() => {});
	});

	it('explains refusals as soon as debug logging is on, without a restart, and never shows the token', async () => {
		const plugin = await load(createMockApp());
		await plugin.applyTransportSettings({ restEnabled: true });
		const ask = () => handles.at(-1)?.handler(new Request('http://127.0.0.1:27131/v1/health', { headers: { authorization: 'Bearer aic_wrong' } }));
		await ask();
		expect(shown.warn).not.toHaveBeenCalled();

		plugin.settings = { ...plugin.settings, debugLogging: true };
		await ask();
		expect(handles).toHaveLength(1);
		expect(shown.warn).toHaveBeenCalledOnce();
		expect(shown.warn.mock.calls[0]?.[1]).toBe('refused with AUTH_REQUIRED');
		expect(String(shown.warn.mock.calls[0]?.map((part: unknown) => JSON.stringify(part)))).not.toContain('aic_wrong');
		expect(shown.error).not.toHaveBeenCalled();
	});

	it('names stored features this build does not have, when debug logging was saved as on', async () => {
		disk.data = { features: ['from-the-future'], debugLogging: true };
		await load(createMockApp());
		expect(shown.warn).toHaveBeenCalledWith('Multi-Agent MCP:', expect.any(String), { stale: ['from-the-future'] });
	});
});

describe('the request log on the shipped composition', () => {
	it('is written outside the vault, by default, and once more when the plugin unloads', async () => {
		vi.stubEnv('HOME', temporaryFolder());
		vi.stubEnv('XDG_DATA_HOME', undefined);
		vi.stubGlobal('window', { setInterval: () => 0, setTimeout });
		try {
			const app = createMockApp();
			Object.setPrototypeOf(app.vault.adapter, FileSystemAdapter.prototype);
			const plugin = await load(app);
			await plugin.applyTransportSettings({ restEnabled: true });
			await handles.at(-1)?.handler(new Request('http://127.0.0.1:27131/v1/nothing', { headers: { authorization: 'Bearer aic_wrong' } }));
			registrations.cleanups.forEach((cleanup) => cleanup());
			const file = `${plugin.requestLog?.folder ?? ''}/api-000001.jsonl`;
			await vi.waitFor(() => expect(existsSync(file)).toBe(true));
			await plugin.requestLog?.flush();
			const text = readFileSync(file, 'utf8');
			expect(text).toContain('"operation":"GET /v1/nothing"');
			expect(text).not.toContain('aic_wrong');
		} finally {
			vi.unstubAllGlobals();
			vi.unstubAllEnvs();
		}
	});
});

describe('changing notes on the shipped composition', () => {
	it('undoes a change after Obsidian restarts, and writes nothing once unloaded', async () => {
		// The history goes to the user's application data folder, so the test gets a home of its own.
		vi.stubEnv('HOME', temporaryFolder());
		vi.stubEnv('XDG_DATA_HOME', undefined);
		vi.stubGlobal('window', { setInterval: () => 0, setTimeout });
		try {
			const app = createMockApp({ files: [ALPHA] });
			Object.setPrototypeOf(app.vault.adapter, FileSystemAdapter.prototype);
			const start = async () => {
				const plugin = await load(app);
				await plugin.setFeatureEnabled('changes', true);
				await plugin.applyTransportSettings({ restEnabled: true });
				const handler = handles.at(-1)?.handler;
				const { token } = await plugin.credentials.createRole({ label: 'team', role: 'writer', neverExpires: false });
				const post = async (path: string, bearer: string, body: object) => {
					const response = await handler?.(
						new Request(`http://127.0.0.1:27131/v1/${path}`, {
							method: 'POST',
							headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
							body: JSON.stringify(body),
						}),
					);
					return (await response?.json()) as { ok: boolean; data: Record<string, string> };
				};
				const session = (await post('sessions', token, {})).data['token'] ?? '';
				return (path: string, body: object) => post(`changes/${path}`, session, body);
			};
			const first = await start();
			const unload = registrations.cleanups[0];
			const operation = { type: 'append_to_section', content: 'two' };
			const { data } = await first('plan', { path: 'Alpha.md', expected_revision: revisionOf(ALPHA.content), operation });
			const change_id = data['change_id'];
			expect(await first('apply', { change_id, idempotency_key: 'k1' })).toMatchObject({ ok: true });
			unload?.();
			expect(await first('undo', { change_id, idempotency_key: 'late' })).toMatchObject({ ok: false });

			const second = await start();
			expect(await second('undo', { change_id, idempotency_key: 'k2' })).toMatchObject({ ok: true });
			expect(await app.vault.read(app.vault.getFileByPath('Alpha.md') ?? raise())).toBe(ALPHA.content);
		} finally {
			vi.unstubAllGlobals();
			vi.unstubAllEnvs();
		}
	});
});

describe('a reload while a change is being written', () => {
	it('waits for that change, so the new history records what really happened', async () => {
		vi.stubEnv('HOME', temporaryFolder());
		vi.stubEnv('XDG_DATA_HOME', undefined);
		vi.stubGlobal('window', { setInterval: () => 0, setTimeout, clearTimeout });
		try {
			const app = createMockApp({ files: [ALPHA] });
			Object.setPrototypeOf(app.vault.adapter, FileSystemAdapter.prototype);
			const first = await load(app);
			const { change } = await first.changes.plan(
				{ path: 'Alpha.md', expectedRevision: revisionOf(ALPHA.content), operation: { type: 'append_to_section', content: 'two' } },
				caller(),
			);
			let finish = (): void => {};
			const process = app.vault.process.bind(app.vault);
			const writing = new Promise<void>((started) => {
				vi.spyOn(app.vault, 'process').mockImplementationOnce(async (file, edit) => {
					started();
					await new Promise<void>((resolve) => (finish = resolve));
					return process(file, edit);
				});
			});
			const applied = first.changes.apply(change, 'k1', caller());
			await writing;

			registrations.cleanups[0]?.();
			const reload = load(app);
			await new Promise((resolve) => setTimeout(resolve, 50));
			finish();
			await applied;
			const second = await reload;
			expect(second.changes.recent(5)).toMatchObject([{ record: { change, outcome: 'applied' } }]);
			expect((await second.changes.apply(change, 'k1', caller())).replayed).toBe(true);
		} finally {
			vi.unstubAllGlobals();
			vi.unstubAllEnvs();
			vi.restoreAllMocks();
		}
	});
});

function raise(): never {
	throw new Error('Alpha.md is gone');
}
