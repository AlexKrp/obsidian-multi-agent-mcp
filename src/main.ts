/**
 * Multi-Agent MCP — an AI-first semantic vault API for Obsidian.
 *
 * The plugin entry owns lifecycle only: settings persistence, the settings tab,
 * the commands, and **composition**. It contains no vault, search, or write logic,
 * because HTTP and MCP must both sit on top of one shared core. See AGENTS.md and
 * docs/internal/architecture.md.
 *
 * ## This file is the composition root
 *
 * Everything the HTTP adapter needs is assembled here and nowhere else, and that
 * placement is the point rather than an accident of where the imports fell:
 *
 * - The app is built from **injected** core services, so `src/adapters/http/` and
 *   everything under `src/core/` stay testable and bundleable with no editor running.
 * - `src/contract/document.ts` builds the *same* app from `{}`, so `api/openapi.json`
 *   describes the contract rather than one installation. If this file were where the
 *   app were constructed, the committed document would depend on the machine that
 *   generated it.
 *
 * Before this task, `createApp` had exactly one non-test caller — the spec generator —
 * so a real installation fell through to `NO_RUNTIME`, `UNKNOWN_PLUGIN_VERSION`, and a
 * `null` vault, and every route answered a refusal. This file is what makes the read
 * path reachable.
 *
 * ## One listener, one runtime, one journal
 *
 * `this.runtime` is composed once and shared by everything, deliberately:
 *
 * - Two runtimes would be two vault revisions, so `in_flight_scans` would report half the
 *   truth and a cursor minted under one revision would be validated against another.
 * - One journal and one credential store outlive every rebind, so changing the port neither
 *   erases the history nor logs every agent out.
 *
 * ## Teardown
 *
 * The listener is registered through `this.register(...)`, so Obsidian stops it on unload
 * without this file writing an `onunload` teardown. That is deliberate: a teardown path
 * that only runs when someone remembers to call it is how a plugin reload leaves a port
 * held and the next load reporting `PORT_IN_USE` against itself.
 */

import { join } from 'node:path';

import { FileSystemAdapter, moment, Notice, parseYaml, Plugin, stringifyYaml } from 'obsidian';
import { serve } from '@hono/node-server';

import { buildCapabilityReport, type CapabilityReport } from './core/capabilities/service.js';
import { CredentialStore, parseRoleCredentials } from './core/auth/credentials.js';
import { ChangeService } from './core/changes/service.js';
import { ChangeJournal } from './core/journal.js';
import { createRuntime, type Runtime } from './core/runtime.js';
import { LruResultCache } from './core/search/cache.js';
import { createFallbackMatcher } from './core/search/matcher.js';
import type { ScannedResult } from './core/search/scan.js';
import type { TextSearchItem } from './core/search/text.js';
import type { MetadataSearchItem } from './core/search/metadata.js';
import type { DependencyStatus } from './core/dependencies.js';
import { askUser, questionOf } from './integrations/ask-user.js';
import { createApiLog } from './integrations/api-log.js';
import { setBackgroundSpeed } from './integrations/background-speed.js';
import { historyFolder, openChangeStore } from './integrations/change-store.js';
import { createObsidianAppPort } from './integrations/obsidian-app.js';
import { createDataviewPort } from './integrations/obsidian-dataview.js';
import { createSmartConnectionsPort } from './integrations/obsidian-smart-connections.js';
import { createTemplaterPort } from './integrations/obsidian-templater.js';
import { createObsidianDependencyProbe } from './integrations/dependencies-obsidian.js';
import { useYaml } from './core/vault/yaml.js';
import { obsidianNormalise } from './integrations/obsidian-path.js';
import { createObsidianVaultPorts } from './integrations/obsidian-vault.js';
import { createObsidianVaultWriter } from './integrations/obsidian-writer.js';
import { RequestLog } from './integrations/request-log.js';
import { createApp, servedTransports, type AppServices } from './adapters/http/app.js';
import type { SearchRuntime } from './adapters/http/routes/search-runtime.js';
import { nodePortProbe, startListener, type ListenerHandle, type ListenerStatus } from './adapters/http/listener.js';
import { createMcpEndpoint, MCP_PATH, type McpEndpoint } from './adapters/mcp/endpoint.js';
import { TLS_ABSENT } from './adapters/http/transport.js';
import { AgenticObsidianSettingTab } from './settings.js';
import { DEFAULT_SETTINGS, type PluginSettings } from './types.js';
import {
	sanitiseFeatureIds,
	unknownFeatureIds,
	type FeatureId,
} from './toggles.js';

/** How often old note text is looked for while Obsidian stays open, so it never outlives its 90 days by much. */
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** How long a line of the request log can wait before it is written. A crash loses at most this much. */
const LOG_INTERVAL_MS = 1000;

/** Where an unloading plugin leaves its last change for the next load, which shares nothing else with it. */
const LAST_CHANGE = Symbol.for('multi-agent-mcp.last-change');
/** A change that Obsidian never finishes must not keep the plugin from loading. */
const LAST_CHANGE_WAIT_MS = 10_000;

export default class MultiAgentMcpPlugin extends Plugin {
	// Plugin declares `settings?: unknown` for exactly this purpose, so this
	// narrows it rather than shadowing it.
	override settings: PluginSettings = { ...DEFAULT_SETTINGS };

	/** Null only if the vault is not a folder on this computer. */
	requestLog: RequestLog | null = null;

	private readonly log = createApiLog(
		() => this.settings.debugLogging,
		(line) => this.requestLog?.write(line),
	);

	/**
	 * The live listener, or `null` when both transports are switched off.
	 *
	 * A field rather than a local because two things need it: teardown, which Obsidian drives
	 * through the registered callback, and the settings tab, which has to show a bind failure
	 * that arrives after the save returned.
	 */
	private listener: ListenerHandle | null = null;

	/** Closed with the listener, because a client may hold a response open. */
	private mcp: McpEndpoint | null = null;

	/** Unsubscribers for the current listener, so a rebind does not accumulate them. */
	private statusSubscriptions: Array<() => void> = [];

	/**
	 * The composed runtime, shared by every request.
	 *
	 * Built eagerly in `onload` rather than lazily on first request, so the vault revision is
	 * already at 1 rather than appearing from nowhere, and so a construction failure surfaces
	 * at load with a stack trace instead of as a `500` on somebody's first call.
	 */
	private readonly runtime: Runtime = createRuntime();

	/** Held here, not per listener, so a rebind does not erase the history. */
	private readonly journal = new ChangeJournal();

	/** Opened in `onload`, before the listener. Null only if the vault is not a folder on this computer. */
	changes: ChangeService | null = null;

	/** Roles are saved with the settings; sessions live and die with this object. */
	readonly credentials = new CredentialStore(
		{
			read: () => this.settings.credentials,
			write: async (credentials) => {
				this.settings = { ...this.settings, credentials };
				await this.saveSettings();
			},
		},
		() => Date.now(),
		(session) => {
			this.questions.set(session.id, askUser(questionOf(session), (allowed) => this.decide(session.id, allowed)));
		},
	);

	/** Notices that wait for an answer, by session. */
	private readonly questions = new Map<string, { hide(): void }>();

	/** The user's answer to an agent that asks to change notes. Only the notice and the settings tab call this. */
	decide(sessionId: string, allowed: boolean): void {
		this.questions.get(sessionId)?.hide();
		this.questions.delete(sessionId);
		const session = this.credentials.decide(sessionId, allowed);
		if (session === null) {
			new Notice('That session has ended.');
			return;
		}
		this.journal.append(
			{
				operation: 'session_decided',
				actor: { actorId: 'user', parentId: null, tier: 'user', clientId: null, sessionId: null },
				path: null,
				result: allowed ? 'accepted' : 'refused',
				detail: { credential_id: session.id, credential_label: session.label, session_name: session.name, folder: session.limit?.folder ?? null },
			},
			Date.now(),
		);
	}

	/** Advanced by every bind and by unload, so a bind that finishes late knows it was replaced. */
	private bindGeneration = 0;

	override async onload(): Promise<void> {
		useYaml({ parse: parseYaml, stringify: stringifyYaml });
		await this.loadSettings();

		this.addSettingTab(new AgenticObsidianSettingTab(this.app, this));

		/**
		 * The vault revision, advanced on every change.
		 *
		 * These four registrations are the only invalidation mechanism the result cache has.
		 * Without them the revision stays at 1 for the life of the process, so a search repeated
		 * after an edit is served the pre-edit answer under a `result_cache: "hit"` — the
		 * confidently wrong answer this repository is organised against. See
		 * `docs/internal/audit-repository.md`, R-001.
		 *
		 * `registerEvent`, not a bare `on`: Obsidian tears plugin event handlers down with the
		 * plugin, so this needs no `onunload` counterpart and cannot outlive a reload.
		 *
		 * Four names rather than one, because `Vault` has no "anything changed" event, and no
		 * coalescing on purpose: `src/core/runtime.ts` argues the conservative direction, where a
		 * spurious bump costs a rescan and a missed one costs a wrong answer. Written out rather
		 * than looped because `Vault.on` has one overload per name, so a union argument matches
		 * none of them.
		 */
		const bumpRevision = (): number => this.runtime.revision.bump();
		this.registerEvent(this.app.vault.on('create', bumpRevision));
		this.registerEvent(this.app.vault.on('modify', bumpRevision));
		this.registerEvent(this.app.vault.on('delete', bumpRevision));
		this.registerEvent(this.app.vault.on('rename', bumpRevision));

		// A command rather than a ribbon icon: there is no view to surface yet, and
		// a ribbon icon with nothing behind it is noise. No default hotkey, per the
		// plugin guidelines.
		this.addCommand({
			id: 'show-capabilities',
			name: 'Show API capabilities',
			callback: () => {
				const report = this.capabilities();
				const enabled = report.features.filter((feature) => feature.enabled);
				new Notice(
					`Multi-Agent MCP ${report.api_version}: core is live, ${
						enabled.length
					} of ${report.features.length} features enabled.`,
				);
			},
		});

		this.addCommand({
			id: 'show-server-status',
			name: 'Show API server status',
			callback: () => {
				new Notice(this.describeListener());
			},
		});

		/**
		 * The listener teardown, registered **once, here**, before the first bind.
		 *
		 * `docs/internal/audit-obsidian-api.md` OBS-API-003 and OBS-API-004, and one edit closes both.
		 *
		 * **003:** registering it inside `startListener` put it *after* the `await` it depends
		 * on. Obsidian can unload the plugin inside that window, `Component.register` then
		 * appends to a cleanup list that has already been drained, and nothing ever calls
		 * `listener.stop()` — the port stays held and the next load reports `PORT_IN_USE`
		 * against itself, which is the exact failure this file's header says the design exists
		 * to prevent.
		 *
		 * **004:** registering it there also meant one callback accumulated per rebind, and a
		 * user toggling the transport twenty times in the settings tab left twenty closures.
		 *
		 * The callback reads `this.listener` lazily, so one registration is sufficient however
		 * many times the listener is replaced. A bind still in flight has no listener to read yet,
		 * so the generation tells it to stop itself when it arrives.
		 */
		let unloaded = false;
		this.register(() => {
			unloaded = true;
			(this.app as { [LAST_CHANGE]?: Promise<unknown> | undefined })[LAST_CHANGE] = this.changes?.stop();
			this.bindGeneration += 1;
			this.closeListener();
			setBackgroundSpeed(false);
			this.questions.forEach((notice) => notice.hide());
			void this.requestLog?.flush();
		});

		this.openRequestLog();

		const changes = await this.openChanges();
		// Obsidian may have unloaded the plugin meanwhile, and nothing would stop a listener bound now.
		if (unloaded) {
			return;
		}
		this.changes = changes;
		if (changes !== null) {
			this.registerInterval(
				window.setInterval(() => {
					void changes.prune().catch((error: unknown) => {
						this.log.error('old change history could not be removed', {}, error);
					});
				}, PRUNE_INTERVAL_MS),
			);
		}
		await this.startListener();
	}

	/** Before the change history, so a history that cannot be opened is in the log. */
	private openRequestLog(): void {
		const { adapter } = this.app.vault;
		if (!(adapter instanceof FileSystemAdapter)) {
			return;
		}
		const log = new RequestLog({
			folder: join(historyFolder(adapter.getBasePath()), 'logs'),
			isOn: () => this.settings.requestLog,
			now: () => Date.now(),
			onProblem: (error) => this.log.error('the request log cannot be written', {}, error),
		});
		this.requestLog = log;
		// With the log switched off this still removes old files.
		this.registerInterval(window.setInterval(() => void log.flush(), LOG_INTERVAL_MS));
	}

	/** Open this vault's change history and build the one service that changes notes. */
	private async openChanges(): Promise<ChangeService | null> {
		const { adapter } = this.app.vault;
		if (!(adapter instanceof FileSystemAdapter)) {
			return null;
		}
		const lastChange = (this.app as { [LAST_CHANGE]?: Promise<unknown> | undefined })[LAST_CHANGE];
		if (lastChange !== undefined) {
			await Promise.race([lastChange, new Promise((resolve) => window.setTimeout(resolve, LAST_CHANGE_WAIT_MS))]);
		}
		const vaultPath = adapter.getBasePath();
		const ports = createObsidianVaultPorts(this.app.vault, this.app.metadataCache, this.log);
		const writer = createObsidianVaultWriter(this.app);
		const now = (): number => Date.now();
		return new ChangeService({
			files: ports.files,
			templates: createTemplaterPort(this.app),
			writer,
			history: await openChangeStore({
				root: historyFolder(vaultPath),
				vaultPath,
				journal: this.journal,
				now,
				revisionAt: (path) => writer.revisionAt(path),
				log: this.log,
			}),
			now,
			newId: () => `chg_${crypto.randomUUID()}`,
			linkedFrom: async (path) => {
				const { resolved } = await ports.structure.linkSnapshot();
				return Object.values(resolved).filter((row) => (row[path] ?? 0) > 0).length;
			},
		});
	}

	override onunload(): void {
		// The listener is torn down through `this.register(...)` in `onload`, so there is nothing to
		// stop here. Never detach open leaves manually: they must reinitialise in place when
		// the plugin updates.
		this.releaseStatusSubscriptions();
	}

	async loadSettings(): Promise<void> {
		// Typed field by field because the data file is user-writable: it can be
		// hand-edited, truncated, or left over from an older build.
		const stored = (await this.loadData()) as {
			features?: unknown;
			debugLogging?: unknown;
			requestLog?: unknown;
			backgroundSpeed?: unknown;
			restEnabled?: unknown;
			mcpEnabled?: unknown;
			restHost?: unknown;
			restPort?: unknown;
			credentials?: unknown;
		} | null;
		const requested = Array.isArray(stored?.features)
			? stored.features.filter((value): value is string => typeof value === 'string')
			: [];

		// A hand-edited or downgraded data file can name features this build does
		// not have. Drop them instead of trusting them.
		const stale = unknownFeatureIds(requested);

		this.settings = {
			features: sanitiseFeatureIds(requested),
			debugLogging: stored?.debugLogging === true,
			requestLog: stored?.requestLog !== false,
			backgroundSpeed: stored?.backgroundSpeed === true,
			restEnabled: stored?.restEnabled === true,
			mcpEnabled: stored?.mcpEnabled === true,
			// Host and port are narrowed rather than trusted. A hand-edited file, or one written
		// by an older build with a different shape, can hold a number where a string belongs
		// and a port of `"1e5"`. `startListener`'s validator is the real gate — it refuses a
		// malformed address and a privileged port — but a value that reaches the validator as
		// the wrong type fails there as an opaque refusal rather than as the obvious
		// "that is not a port".
		restHost: typeof stored?.restHost === 'string' ? stored.restHost : DEFAULT_SETTINGS.restHost,
		restPort: typeof stored?.restPort === 'number' && Number.isInteger(stored.restPort) ? stored.restPort : DEFAULT_SETTINGS.restPort,
			credentials: parseRoleCredentials(stored?.credentials),
		};
		// After the assignment, because the switch itself was only just read.
		if (stale.length > 0) {
			this.log.debug('ignoring unknown feature ids', { stale });
		}
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	/**
	 * Persist a feature toggle. Ids are re-sanitised on the way in so a disabled
	 * feature can never linger in the stored list and silently re-enable itself
	 * after an upgrade.
	 */
	async setFeatureEnabled(id: FeatureId, enabled: boolean): Promise<void> {
		const current = new Set(this.settings.features);
		if (enabled) {
			current.add(id);
		} else {
			current.delete(id);
		}
		this.settings = {
			...this.settings,
			features: sanitiseFeatureIds([...current]),
		};
		await this.saveSettings();
	}

	/**
	 * Replace the transport settings and rebind.
	 *
	 * `docs/internal/transport.md`'s hot-application rule: a change takes effect immediately, so this
	 * stops any existing listener before starting the new one rather than leaving the old port
	 * held — which would otherwise fail the new bind with `PORT_IN_USE` against itself.
	 *
	 * Returns the settled status so a settings save can render a failure inline. It never
	 * throws: a refused bind is a value, and a settings tab that threw would leave the user
	 * with no explanation and a port that is not listening.
	 */
	async applyTransportSettings(changes: {
		readonly restEnabled?: boolean;
		readonly mcpEnabled?: boolean;
		readonly restHost?: string;
		readonly restPort?: number;
	}): Promise<ListenerStatus> {
		this.settings = { ...this.settings, ...changes };
		await this.saveSettings();
		await this.stopListener();
		return this.startListener();
	}

	/**
	 * Availability of each third-party plugin.
	 *
	 * Read per request rather than cached, so a user enabling Smart Connections mid-session is
	 * reflected without reloading the plugin.
	 */
	dependencyStatus(): DependencyStatus {
		return createObsidianDependencyProbe(this.app).status();
	}

	capabilities(): CapabilityReport {
		return buildCapabilityReport({
			enabled: this.settings.features,
			dependencies: this.dependencyStatus(),
			pluginVersion: this.manifest.version,
			journalUnavailable: this.changes !== null && this.changes.problem() !== null,
		});
	}

	/* ---------------------------------------------------------------------- *
	 * Search services
	 * ---------------------------------------------------------------------- */

	/**
	 * The `SearchRuntime` the search routes are handed.
	 *
	 * A method rather than a field so each listener gets its own caches: the cache is keyed on the
	 * vault revision, which makes stale entries *unreachable* rather than *wrong*, so sharing one
	 * across a restart would only cost memory — but sharing one across two live listeners during a
	 * settings change would mean two listeners evicting each other's entries for no benefit.
	 *
	 * Two caches rather than one, because they hold differently-typed values. One cache of
	 * `unknown` would need a cast at every read, and a cast is where a schema stops being enforced.
	 */
	private searchRuntime(): SearchRuntime {
		const pause = async (): Promise<void> =>
			new Promise((resolve) => {
				window.setTimeout(resolve, 0);
			});
		return {
			pause,
			matcher: createFallbackMatcher(),
			textCache: new LruResultCache<ScannedResult<TextSearchItem>>(),
			metadataCache: new LruResultCache<ScannedResult<MetadataSearchItem>>(),
			// `deadlineAtMs` is `number | null` at the adapter's edge and `number | undefined`
			// in core. Null and absent both mean "no deadline", and the conversion is written out
			// rather than `?? undefined` because the two shapes are different types on purpose: a
			// caller should not be able to pass one meaning as the other by accident.
			admit: async (request) => {
				let waitingSince: number | null = null;
				const admission = await this.runtime.admit({
					credentialId: request.credentialId,
					expectedCost: request.expectedCost,
					...(request.deadlineAtMs === null ? {} : { deadlineAtMs: request.deadlineAtMs }),
					now: request.now,
					yieldToEventLoop: () => {
						waitingSince ??= Date.now();
						return pause();
					},
				});
				if (waitingSince !== null) {
					this.log.debug('waited for a search slot', { session: request.credentialId, ms: Date.now() - waitingSince });
				}
				return admission;
			},
		};
	}

	/* ---------------------------------------------------------------------- *
	 * The listener
	 * ---------------------------------------------------------------------- */

	/**
	 * Start the listener if either transport is on, and do nothing if both are off.
	 *
	 * `onload` registers the one teardown, so nothing is registered here. That callback is
	 * synchronous because `onunload` is, and `stop()` is documented as synchronous for the same
	 * reason: a teardown that could not complete would leave the port held across a reload.
	 */
	private async startListener(): Promise<ListenerStatus> {
		// Before the early return, so switching off also replaces a bind still in flight.
		this.bindGeneration += 1;
		const generation = this.bindGeneration;
		this.applyBackgroundSpeed();
		if (!this.serverEnabled()) {
			return {
				state: 'stopped',
				host: this.settings.restHost,
				port: this.settings.restPort,
			};
		}

		const services: AppServices = {
			// The only place the vault enters the system. `createObsidianVaultPorts` is the
			// adapter that maps Obsidian's shapes onto core's ports, and it is the only file
			// allowed to know what a `TFile` is.
			vault: createObsidianVaultPorts(this.app.vault, this.app.metadataCache, this.log),

			// Read per request so a toggle change applies without a reload. Note this is the
			// *setting*, not the listener's own state: a user who switches the transport off
			// gets `TRANSPORT_DISABLED` immediately, without waiting for the socket to close.
			transport: servedTransports(
				() => this.settings.restEnabled,
				() => this.settings.mcpEnabled,
			),
			features: {
				enabled: () => this.settings.features,
				dependencies: () => this.dependencyStatus(),
			},
			environment: {
				now: () => Date.now(),
				// `req_` shaped as docs/internal/api-contract.md shows. The random component is what makes
				// it a correlation id rather than a counter: two Obsidian windows must not mint
				// the same value, and a counter would restart with the window.
				newRequestId: () => `req_${Math.random().toString(36).slice(2, 10)}`,
			},
			runtime: this.runtime,
			journal: this.journal,
			log: this.log,
			auth: this.credentials,
			sessions: this.credentials,
			...(this.changes === null ? {} : { changes: this.changes }),
			semantic: createSmartConnectionsPort(this.app),
			dataview: createDataviewPort(this.app),
			obsidian: createObsidianAppPort(this.app, (date, pattern) => {
				// Obsidian's types describe `moment` as a module, which TypeScript 6 and later do not let us call. It is the function.
				const callMoment = moment as unknown as typeof moment.default;
				const day = date === null ? callMoment() : callMoment(date, 'YYYY-MM-DD', true);
				return day.isValid() ? day.format(pattern) : null;
			}),

			// The search services. Built per listener rather than held on the plugin, so a
			// settings change that restarts the transport does not silently swap the caches out
			// from under an in-flight request.
			//
			// `admit` delegates to `this.runtime.admit` rather than reaching for the limiter
			// directly. That is the whole reason `Runtime.admit` exists: the slot is taken first
			// and released first on refusal, and a composition site that could call the two
			// halves separately would eventually get that order wrong on one path.
			search: this.searchRuntime(),

			pluginVersion: this.manifest.version,
			// Delegate to Obsidian's own `normalizePath` rather than our prediction of it. The
			// probe confirmed the two agree, so this is a preference rather than a risk — see
			// docs/internal/open-decisions.md, "Provisional and verified".
			pathNormaliser: obsidianNormalise,
		};
		const app = createApp(services);
		const mcp = createMcpEndpoint(services, this.credentials);

		const handle = await startListener(
			{ host: this.settings.restHost, port: this.settings.restPort },
			{
				serve,
				handler: (request) => (new URL(request.url).pathname === MCP_PATH ? mcp.fetch(request) : app.fetch(request)),
				// TLS arrives with the optional LAN bind, and is additive by design. Phase 1
				// binds loopback, where cleartext is acceptable because that traffic cannot be
				// sniffed off-host — see AGENTS.md, "Security defaults".
				tls: TLS_ABSENT,
				portProbe: nodePortProbe(),
				report: ({ kind, message }) => {
					this.log.debug(message, { kind });
					this.requestLog?.write({ level: kind === 'bind_failed' ? 'error' : 'info', event: 'server', kind, message });
				},
			},
		);

		if (generation !== this.bindGeneration) {
			void mcp.close();
			return handle.stop();
		}
		this.listener = handle;
		this.mcp = mcp;

		// One subscription, doing both jobs. Two would be two places a bind failure could be
		// reported from, and the second is the one that gets forgotten.
		//
		// Observed, not thrown. The reference project's failure was a port clash that was only
		// `console.error`'d, so the plugin looked loaded with no server and no explanation; a
		// Notice is the difference between a user who knows and a user who files a bug.
		this.statusSubscriptions.push(
			handle.subscribe((status) => {
				if (status.state !== 'failed' || status.failure === undefined) {
					return;
				}
				new Notice(`Multi-Agent MCP: ${status.failure.message}`, 0);
			}),
		);

		return handle.status();
	}

	/**
	 * Stop the current listener, if any.
	 *
	 * Status subscriptions are released here rather than in `onunload` alone, because a rebind
	 * replaces the handle — a subscription left attached to a stopped handle is a closure over a
	 * dead object, and one per save is a slow leak in a settings tab a user toggles often.
	 */
	private async stopListener(): Promise<void> {
		this.releaseStatusSubscriptions();
		this.closeListener();
	}

	private closeListener(): void {
		void this.mcp?.close();
		this.mcp = null;
		this.listener?.stop();
		this.listener = null;
	}

	/** Only while the server is on: without agents there is nothing to be fast for. */
	applyBackgroundSpeed(): void {
		if (!setBackgroundSpeed(this.settings.backgroundSpeed && this.serverEnabled())) {
			this.log.debug('this Obsidian offers no way to stay fast in the background');
		}
	}

	/** Whether the port should be open: one port serves both transports. */
	serverEnabled(): boolean {
		return this.settings.restEnabled || this.settings.mcpEnabled;
	}

	private releaseStatusSubscriptions(): void {
		for (const unsubscribe of this.statusSubscriptions) {
			unsubscribe();
		}
		this.statusSubscriptions = [];
	}

	/** One sentence about the listener, for the command palette. Never throws. */
	describeListener(): string {
		const handle = this.listener;
		if (handle === null) {
			return this.serverEnabled()
				? 'The API server is not running: the listener has not started.'
				: 'The API server is switched off. Enable it in Settings → Multi-Agent MCP → Server.';
		}
		const status = handle.status();
		switch (status.state) {
			case 'listening':
				return `The API server is listening on http://${status.host}:${status.port}.`;
			case 'failed':
				return `The API server could not start. ${status.failure?.message ?? ''}`;
			case 'starting':
				return 'The API server is starting.';
			case 'stopped':
				return 'The API server is stopped.';
		}
	}

	/**
	 * The handle, for the settings tab.
	 *
	 * Exposed rather than the status so the tab can subscribe, which is what lets a bind
	 * failure that lands after the save returned still update the row that asked for it.
	 */
	listenerHandle(): ListenerHandle | null {
		return this.listener;
	}
}