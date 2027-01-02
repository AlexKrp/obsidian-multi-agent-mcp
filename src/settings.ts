/**
 * The settings tab.
 *
 * Uses Obsidian's declarative settings API (1.13.0+), which is what makes these
 * settings appear in the settings search. Two consequences worth knowing:
 *
 * 1. `minAppVersion` can therefore not go below 1.13.0. The imperative `display()` style and the
 *    declarative definitions are mutually exclusive — rendering both would
 *    duplicate every row.
 * 2. Control values are read and written through `getControlValue` and
 *    `setControlValue`, because a feature toggle is a member of a list rather
 *    than its own stored key. The base class would otherwise look for a literal
 *    `feature:search` property on the settings object.
 */

import {
	Notice,
	PluginSettingTab,
	type App,
	type SettingDefinition,
	type SettingDefinitionItem,
} from 'obsidian';

import type { LiveSession, Role } from './core/auth/credentials.js';
import { REQUIRED_PLUGINS } from './core/dependencies.js';
import { questionOf } from './integrations/ask-user.js';
import type { ChangeRecord } from './core/changes/history.js';
import type MultiAgentMcpPlugin from './main.js';
import { isApiError } from './errors.js';
import { FEATURE_TOGGLES, type FeatureId } from './toggles.js';

/** Control-key namespace for the per-feature toggles. */
const FEATURE_KEY_PREFIX = 'feature:';

function featureKey(id: FeatureId): string {
	return `${FEATURE_KEY_PREFIX}${id}`;
}

function featureIdFromKey(key: string): FeatureId | null {
	if (!key.startsWith(FEATURE_KEY_PREFIX)) {
		return null;
	}
	const id = key.slice(FEATURE_KEY_PREFIX.length);
	return FEATURE_TOGGLES.some((toggle) => toggle.id === id) ? (id as FeatureId) : null;
}

function when(epochMs: number): string {
	return new Date(epochMs).toLocaleString();
}

function rightsOf({ scopes, limit, asked }: LiveSession): string {
	if (!scopes.includes('vault:update')) {
		return asked === 'waiting' ? 'reads, and waits for you' : 'only reads';
	}
	return limit?.folder == null ? 'may change notes' : `may change notes in ${limit.folder}`;
}

const RECENT_CHANGES = 20;

const CHANGE_WORDS: Partial<Record<ChangeRecord['operation'], string>> = {
	create_file: 'created',
	create_from_template: 'created',
	move_file: 'moved',
	delete_file: 'deleted',
	undo: 'undid a change in',
};

const EMPTY_DRAFT = { label: '', role: 'reader', neverExpires: false } as const;

export class AgenticObsidianSettingTab extends PluginSettingTab {
	private readonly plugin: MultiAgentMcpPlugin;

	/** The credential being filled in. Never saved. */
	private draft: { label: string; role: Role; neverExpires: boolean } = EMPTY_DRAFT;

	/** The token just created, shown until the tab closes or another replaces it. Never saved. */
	private revealed: { readonly label: string; readonly token: string } | null = null;

	/** True after the first press on "Clear change history", until the second press or until the tab closes. */
	private confirmingClear = false;

	constructor(app: App, plugin: MultiAgentMcpPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	override hide(): void {
		if (this.revealed !== null || this.confirmingClear) {
			this.revealed = null;
			this.confirmingClear = false;
			// Obsidian redraws the rows it built last, so without this the token is back on reopening.
			this.update();
		}
		super.hide();
	}

	/**
	 * Read a control's current value. Overrides the base implementation, which
	 * expects one stored property per control key.
	 */
	override getControlValue(key: string): unknown {
		const feature = featureIdFromKey(key);
		if (feature) {
			return this.plugin.settings.features.includes(feature);
		}
		if (key === 'debugLogging') {
			return this.plugin.settings.debugLogging;
		}
		if (key === 'requestLog') {
			return this.plugin.settings.requestLog;
		}
		if (key === 'backgroundSpeed') {
			return this.plugin.settings.backgroundSpeed;
		}
		if (key === 'restEnabled') {
			return this.plugin.settings.restEnabled;
		}
		if (key === 'mcpEnabled') {
			return this.plugin.settings.mcpEnabled;
		}
		if (key === 'restHost') {
			return this.plugin.settings.restHost;
		}
		if (key === 'restPort') {
			return this.plugin.settings.restPort;
		}
		if (key === 'credentialLabel') {
			return this.draft.label;
		}
		if (key === 'credentialRole') {
			return this.draft.role;
		}
		if (key === 'credentialNeverExpires') {
			return this.draft.neverExpires;
		}
		return undefined;
	}

	/**
	 * Persist a control's new value.
	 *
	 * The three transport controls do not simply save: they **rebind**. docs/internal/transport.md's hot
	 * application rule means a change takes effect immediately, so a host or port edit that only
	 * persisted would leave the API listening on the old address — a settings UI that lies about
	 * where the server is. `applyTransportSettings` stops the old listener first, or the new bind
	 * would fail against the port this plugin is itself holding.
	 */
	override async setControlValue(key: string, value: unknown): Promise<void> {
		const feature = featureIdFromKey(key);
		if (feature) {
			await this.plugin.setFeatureEnabled(feature, value === true);
			return;
		}
		if (key === 'debugLogging' || key === 'requestLog' || key === 'backgroundSpeed') {
			this.plugin.settings = {
				...this.plugin.settings,
				[key]: value === true,
			};
			await this.plugin.saveSettings();
			if (key === 'backgroundSpeed') {
				this.plugin.applyBackgroundSpeed();
			}
			return;
		}
		if (key === 'restEnabled' || key === 'mcpEnabled') {
			await this.plugin.applyTransportSettings({ [key]: value === true });
			this.update();
			if (value === true && this.plugin.settings.credentials.length === 0) {
				new Notice('The server is on, but no agent can read anything until you create a credential.');
			}
			return;
		}
		if (key === 'credentialLabel' && typeof value === 'string') {
			this.draft = { ...this.draft, label: value };
			return;
		}
		if (key === 'credentialRole' && (value === 'reader' || value === 'writer' || value === 'lead')) {
			this.draft = { ...this.draft, role: value };
			return;
		}
		if (key === 'credentialNeverExpires') {
			this.draft = { ...this.draft, neverExpires: value === true };
			return;
		}
		if (key === 'restHost' && typeof value === 'string' && value.trim().length > 0) {
			await this.plugin.applyTransportSettings({ restHost: value.trim() });
			this.update();
			return;
		}
		if (key === 'restPort' && typeof value === 'number' && Number.isInteger(value)) {
			await this.plugin.applyTransportSettings({ restPort: value });
			this.update();
		}
	}

	override getSettingDefinitions(): SettingDefinitionItem[] {
		return [
			this.statusGroup(),
			this.serverGroup(),
			this.newCredentialGroup(),
			this.credentialsList(),
			...this.questionsGroup(),
			this.sessionsList(),
			this.changesGroup(),
			this.featuresGroup(),
			this.diagnosticsGroup(),
		];
	}

	/**
	 * The transport controls, and the live state of the listener.
	 *
	 * The state row is the important one. A bind that fails after the save returned is the
	 * reference project's central operational defect — it was only `console.error`'d, so the
	 * plugin looked loaded with no server and no explanation. Here a refusal is rendered from
	 * `ListenerStatus.failure.message`, which `transport.ts` writes as a sentence naming the
	 * address, the cause, and what to do about it.
	 */
	private serverGroup(): SettingDefinitionItem {
		const handle = this.plugin.listenerHandle();
		const status = handle?.status();

		const state: SettingDefinition = {
			name: 'Server status',
			desc: this.describeStatus(status?.state ?? 'stopped', handle?.host, handle?.port, status?.failure?.message),
		};

		return {
			type: 'group',
			heading: 'Server',
			items: [
				{
					name: 'Enable the REST API',
					desc:
						'Off by default. When on, this plugin listens for agent requests. Agents are not ' +
						'browsers and cannot read anything until they hold a credential, but the port is ' +
						'open from the moment this is switched on.',
					aliases: ['rest', 'listener', 'http'],
					control: { type: 'toggle' as const, key: 'restEnabled', defaultValue: false },
				},
				{
					name: 'Enable MCP',
					desc:
						'Off by default. Lets MCP clients such as Claude Code connect at /mcp, on the same ' +
						'address and port. It works with the REST API on or off, and needs a credential too.',
					aliases: ['mcp', 'claude', 'agent'],
					control: { type: 'toggle' as const, key: 'mcpEnabled', defaultValue: false },
				},
				{
					name: 'Address',
					desc:
						'Loopback (127.0.0.1) is served in cleartext, which is safe because that traffic ' +
						'cannot be read off this machine. Any other address is refused until TLS is ' +
						'available, because a LAN listener in cleartext can be read by anything else on ' +
						'the network.',
					aliases: ['host', 'bind'],
					control: { type: 'text' as const, key: 'restHost', defaultValue: this.plugin.settings.restHost },
				},
				{
					name: 'Port',
					desc: 'The port to listen on. Changing it restarts the server.',
					aliases: ['port'],
					control: { type: 'number' as const, key: 'restPort', defaultValue: this.plugin.settings.restPort },
				},
				{
					name: 'Full speed in the background',
					desc:
						'Obsidian becomes much slower while its window is covered, hidden, or minimized, and agents wait. ' +
						'This prevents it while the server is on. Your other plugins and every other open vault then also work ' +
						'at full speed. A change takes effect the next time the window goes out of sight. ' +
						'Note: Turning this option on can use more battery and processor time.',
					aliases: ['minimized', 'hidden', 'battery', 'slow'],
					control: { type: 'toggle' as const, key: 'backgroundSpeed', defaultValue: false },
				},
				state,
			],
		};
	}

	/**
	 * One sentence about the listener.
	 *
	 * Never throws and never returns an empty string: an empty description would leave a row
	 * that looks broken rather than one that says nothing is listening.
	 */
	private describeStatus(
		state: string,
		host: string | undefined,
		port: number | undefined,
		failure: string | undefined,
	): string {
		if (state === 'failed') {
			return failure ?? 'The server could not start, and no reason was reported.';
		}
		if (state === 'listening' && host !== undefined && port !== undefined) {
			return `Listening on http://${host}:${port}.`;
		}
		if (state === 'starting') {
			return 'Starting.';
		}
		return this.plugin.serverEnabled()
			? 'Not running. The server is enabled but no listener is bound.'
			: 'Off. Enable REST or MCP above to let agents reach this vault.';
	}

	private newCredentialGroup(): SettingDefinitionItem {
		const revealed = this.revealed;
		return {
			type: 'group',
			heading: 'New credential',
			items: [
				{
					name: 'Label',
					desc: 'A name for you to recognise it by, such as the agent or client that will use it.',
					control: { type: 'text' as const, key: 'credentialLabel', defaultValue: '' },
				},
				{
					name: 'Role',
					desc: 
						'A reader can read and search notes. A writer can also create, edit, and move them once ' +
						'"Change notes" is on, and delete them once "Delete notes" is on too. A lead reads, and asks you in ' +
						'Obsidian before it changes notes. It can then let its helper agents do less than itself.',
					control: {
						type: 'dropdown' as const,
						key: 'credentialRole',
						defaultValue: 'reader',
						options: { reader: 'Reader', writer: 'Writer', lead: 'Lead' },
					},
				},
				{
					name: 'Never expires',
					desc:
						'Off: the credential stops working after 30 days. Warning: a token that leaks and ' +
						'never expires works until you notice and revoke it.',
					control: { type: 'toggle' as const, key: 'credentialNeverExpires', defaultValue: false },
				},
				{
					name: 'Create credential',
					desc: 'Shows the token once. Only its hash is saved.',
					action: () => {
						this.run(async () => {
							const label = this.draft.label.trim();
							if (label === '') {
								new Notice('Enter a label first.');
								return;
							}
							await this.createCredential(label);
						});
					},
				},
				{
					name: 'Copy MCP client config',
					desc:
						'Creates a credential with the choices above and copies JSON for the client, such as ' +
						'Claude Code. It holds the token, so keep it out of a project .mcp.json: that file is ' +
						'meant to be committed.',
					aliases: ['mcp', 'claude'],
					action: () => {
						this.run(() => this.copyMcpConfig());
					},
				},
				...(revealed === null
					? []
					: [
							{
								name: `Copy the token for ${revealed.label}`,
								desc: `${revealed.token} — copy it now. It is gone when you close this tab.`,
								searchable: false,
								action: () => {
									this.run(async () => {
										await navigator.clipboard.writeText(revealed.token);
										new Notice('Token copied.');
									});
								},
							},
						]),
			],
		};
	}

	private credentialsList(): SettingDefinitionItem {
		// Read once, so an index always names the row that was drawn.
		const roles = this.plugin.settings.credentials;
		return {
			type: 'list',
			heading: 'Credentials',
			emptyState: 'None. No agent can connect.',
			items: roles.map((role) => ({
				name: role.label,
				desc: [
					role.role,
					`${role.prefix}…`,
					role.expires_at === null
						? 'never expires'
						: `${Date.now() >= role.expires_at ? 'expired' : 'expires'} ${when(role.expires_at)}`,
					role.last_used_at === null ? 'never used' : `last opened a session ${when(role.last_used_at)}`,
				].join(' · '),
			})),
			onDelete: (index) => {
				const role = roles[index];
				if (role !== undefined) {
					this.run(async () => {
						await this.plugin.credentials.revokeRole(role.id);
						new Notice(`Revoked ${role.label} and ended its sessions.`);
					});
				}
			},
		};
	}

	/** The same question as in the notice, for a user who closed that. Only there while something waits. */
	private questionsGroup(): readonly SettingDefinitionItem[] {
		const waiting = this.plugin.credentials.sessions().filter(({ asked }) => asked === 'waiting');
		const answer = (id: string, allowed: boolean) => () => {
			this.plugin.decide(id, allowed);
			this.update();
		};
		return waiting.length === 0
			? []
			: [
					{
						type: 'group',
						heading: 'Waiting for your answer',
						items: waiting.flatMap((session) => [
							{ name: `Allow: ${session.name ?? ''}`, desc: questionOf(session), action: answer(session.id, true) },
							{ name: `Don't allow: ${session.name ?? ''}`, desc: 'It keeps reading, and cannot ask again for ten minutes.', action: answer(session.id, false) },
						]),
					},
				];
	}

	private sessionsList(): SettingDefinitionItem {
		const sessions = this.plugin.credentials.sessions();
		return {
			type: 'list',
			heading: 'Live sessions',
			emptyState: 'No agent is connected.',
			items: sessions.map((session) => ({
				name: session.name === null ? session.label : `${session.label}: ${session.name}`,
				desc: [
					session.id,
					rightsOf(session),
					...sessions.filter(({ id }) => id === session.openedBy).map(({ id, name }) => `opened by ${name ?? id}`),
					`started ${when(session.openedAt)}`,
					`last used ${when(session.lastUsedAt)}`,
					`${String(session.reads)} reads`,
					`${String(session.writes)} changes`,
					...(session.lastNote === null ? [] : [`last note ${session.lastNote}`]),
				].join(' · '),
			})),
			onDelete: (index) => {
				const session = sessions[index];
				if (session !== undefined) {
					this.plugin.credentials.end(session.id);
					this.update();
				}
			},
		};
	}

	private changesGroup(): SettingDefinitionItem {
		const changes = this.plugin.changes;
		const problem = changes === null ? 'This vault is not a folder on this computer.' : changes.problem();
		const recent = changes?.recent(RECENT_CHANGES) ?? [];
		return {
			type: 'group',
			heading: 'Recent changes',
			items: [
				...(problem === null ? [] : [{ name: 'Agents cannot change notes', desc: problem }]),
				...(recent.length > 0 || problem !== null
					? []
					: [{ name: 'No changes yet', desc: 'Changes made by agents appear here, and you can undo them.' }]),
				...recent.map(({ record, undone }) => this.changeRow(record, undone)),
				{
					name: this.confirmingClear ? 'Press again to clear the change history' : 'Clear change history',
					desc:
						'Deletes the recorded changes and the earlier note text kept for undo. Your notes stay as they ' +
						'are, and earlier changes can no longer be undone.',
					disabled: changes === null,
					action: () => {
						if (!this.confirmingClear) {
							this.confirmingClear = true;
							this.update();
							return;
						}
						this.confirmingClear = false;
						this.run(async () => {
							await this.plugin.changes?.clearHistory();
							new Notice('Change history cleared.');
						});
					},
				},
			],
		};
	}

	private changeRow(record: ChangeRecord, undone: boolean): SettingDefinition {
		const note = record.to === null ? record.path : `${record.path} → ${record.to}`;
		const { parentId, tier } = record.actor;
		const role = this.plugin.settings.credentials.find(({ id }) => id === parentId);
		const what = `${CHANGE_WORDS[record.operation] ?? 'edited'} ${note}`;
		const desc = [
			tier === 'user' ? 'by you' : `by ${role?.label ?? 'a revoked credential'}`,
			when(record.at),
			...(undone ? ['undone'] : []),
			...(record.outcome === 'applied' ? [] : [record.outcome === 'unknown' ? 'outcome unknown' : 'not applied']),
		].join(' · ');
		if (undone || record.outcome !== 'applied') {
			return { name: what.charAt(0).toUpperCase() + what.slice(1), desc };
		}
		return {
			name: `Undo: ${what}`,
			desc,
			action: () => {
				this.run(async () => {
					try {
						await this.plugin.changes?.undoAsUser(record.change);
						new Notice(`Undone in ${record.path}.`);
					} catch (error: unknown) {
						if (!isApiError(error)) {
							throw error;
						}
						new Notice(
							error.code === 'REVISION_CONFLICT' || error.code === 'NOTE_NOT_FOUND'
								? 'Not undone: the note was changed, moved, or deleted after this change.'
								: `Not undone. ${error.message}`,
							0,
						);
					}
				});
			},
		};
	}

	private async createCredential(label: string): Promise<string> {
		const { token } = await this.plugin.credentials.createRole({ ...this.draft, label });
		this.revealed = { label, token };
		this.draft = EMPTY_DRAFT;
		return token;
	}

	/** JSON rather than a command to paste, because a command leaves the token in shell history. */
	private async copyMcpConfig(): Promise<void> {
		const token = await this.createCredential(this.draft.label.trim() || 'MCP client');
		const { restHost, restPort, mcpEnabled } = this.plugin.settings;
		const host = restHost.includes(':') ? `[${restHost}]` : restHost;
		const config = {
			mcpServers: {
				'multi-agent-mcp': {
					type: 'http',
					url: `http://${host}:${String(restPort)}/mcp`,
					headers: { Authorization: `Bearer ${token}` },
				},
			},
		};
		await navigator.clipboard.writeText(JSON.stringify(config, null, 2));
		new Notice(
			'Config copied. It holds a secret token: do not paste it into a project .mcp.json that you commit.' +
				(mcpEnabled ? '' : ' MCP is switched off, so enable it before connecting.'),
			0,
		);
	}

	/** Run a button's work, redraw, and say so if the change could not be saved. */
	private run(work: () => Promise<void>): void {
		work()
			.catch(() => {
				new Notice('That could not be completed, so it may be undone when Obsidian restarts. Try again.', 0);
			})
			.finally(() => {
				this.update();
			});
	}

	/** Read-only rows describing what is live right now. */
	private statusGroup(): SettingDefinitionItem {
		const report = this.plugin.capabilities();
		const enabled = report.features.filter((feature) => feature.enabled);
		const status = this.plugin.dependencyStatus();

		const row = (name: string, desc: string): SettingDefinition => ({
			name,
			desc,
		});

		return {
			type: 'group',
			heading: 'Status',
			items: [
				row('API version', `This build speaks ${report.api_version}.`),
				row(
					'Always available',
					`No toggle required: ${report.core.join(', ')}. Every other capability is a feature and starts disabled.`,
				),
				row(
					'Enabled features',
					enabled.length === 0
						? 'None. The core surface is live; each feature is opt-in.'
						: enabled.map((feature) => feature.label).join(', '),
				),
				row(
					'Plugins some features need',
					FEATURE_TOGGLES.filter(({ planned }) => planned !== true)
						.flatMap(({ label, dependencies }) =>
							dependencies.map((id) => `${REQUIRED_PLUGINS[id].name} ${REQUIRED_PLUGINS[id].minVersion} or newer, for “${label}”: ${status[id] ? 'found' : 'not found, too old, or switched off'}`),
						)
						.join(' · '),
				),
				{
					name: 'Refresh status',
					desc: 'Re-read plugin availability and the current capability report.',
					action: () => {
						this.update();
					},
				},
			],
		};
	}

	private featuresGroup(): SettingDefinitionItem {
		const report = this.plugin.capabilities();

		return {
			type: 'group',
			heading: 'Features',
			items: FEATURE_TOGGLES.filter(({ planned }) => planned !== true).flatMap((toggle): SettingDefinition[] => {
				const capability = report.features.find((entry) => entry.id === toggle.id);
				const missing = capability?.missing_dependencies ?? [];
				const notes = [`Requires ${toggle.scopes.join(', ')}.`];

				if (!toggle.hotReloadable) {
					notes.push('Changing this takes effect after a plugin reload.');
				}
				if (toggle.optionalInMcp) {
					notes.push('Agents that are connected see the change after they connect again.');
				}

				return [
					{
						name: toggle.label,
						desc: `${toggle.description} ${notes.join(' ')}`,
						aliases: [toggle.id],
						control: {
							type: 'toggle' as const,
							key: featureKey(toggle.id),
							defaultValue: false,
						},
					},
					...missing.map((id) => {
						const { name, minVersion, url } = REQUIRED_PLUGINS[id];
						return {
							name: `Get ${name}`,
							desc:
								`“${toggle.label}” needs ${name} ${minVersion} or newer. It is not installed, too old, or switched off. ` +
								'Click to open its page and install it. If you have it, update it or switch it on under Community plugins.',
							action: () => {
								window.open(url);
							},
						};
					}),
				];
			}),
		};
	}

	private diagnosticsGroup(): SettingDefinitionItem {
		const log = this.plugin.requestLog;
		const problem = log === null ? 'This vault is not a folder on this computer.' : log.problem();
		return {
			type: 'group',
			heading: 'Diagnostics',
			items: [
				{
					name: 'Request log',
					desc:
						'Keeps a line on this computer, outside the vault, for each request: which agent, what it asked for, ' +
						'which note, how it ended, and how long it took. Never note text, search words, or tokens. ' +
						'Kept for 14 days and at most 50 MB.',
					control: { type: 'toggle' as const, key: 'requestLog', defaultValue: true },
				},
				...(problem === null ? [] : [{ name: 'The request log is not being written', desc: problem }]),
				...(log === null
					? []
					: [
							{
								name: 'Copy the request log folder',
								desc: log.folder,
								action: () => {
									this.run(async () => {
										await navigator.clipboard.writeText(log.folder);
										new Notice('Folder copied.');
									});
								},
							},
							{
								name: 'Clear request log',
								desc: 'Deletes the log files. Your notes and the change history stay as they are.',
								action: () => {
									this.run(async () => {
										await log.clear();
										new Notice('Request log cleared.');
									});
								},
							},
						]),
				{
					name: 'Debug logging',
					desc:
						'Explains refused requests, searches, and the server in the developer console. It can show the ' +
						'names of notes and messages from other plugins. Unexpected errors always appear there. These details are never saved or sent.',
					control: { type: 'toggle' as const, key: 'debugLogging', defaultValue: false },
				},
			],
		};
	}
}
