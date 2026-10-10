/**
 * The settings tab.
 *
 * Uses Obsidian's declarative settings API (1.13.0+), which is what makes these
 * settings appear in the settings search. Two consequences worth knowing:
 *
 * 1. `minAppVersion` is therefore 1.13.0. The imperative `display()` style and the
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

import type AgenticObsidianPlugin from './main.js';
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

export class AgenticObsidianSettingTab extends PluginSettingTab {
	private readonly plugin: AgenticObsidianPlugin;

	constructor(app: App, plugin: AgenticObsidianPlugin) {
		super(app, plugin);
		this.plugin = plugin;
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
		if (key === 'restEnabled') {
			return this.plugin.settings.restEnabled;
		}
		if (key === 'restHost') {
			return this.plugin.settings.restHost;
		}
		if (key === 'restPort') {
			return this.plugin.settings.restPort;
		}
		return undefined;
	}

	/**
	 * Persist a control's new value.
	 *
	 * The three transport controls do not simply save: they **rebind**. docs/transport.md's hot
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
		if (key === 'debugLogging') {
			this.plugin.settings = {
				...this.plugin.settings,
				debugLogging: value === true,
			};
			await this.plugin.saveSettings();
			return;
		}
		if (key === 'restEnabled') {
			await this.plugin.applyTransportSettings({ restEnabled: value === true });
			this.update();
			// Said once, at the moment it becomes true, because that is the only moment the
			// user can act on it. `docs/audit-repository.md` R-004: the transport defaults to
			// off, and no credential is composed yet, so enabling this makes every note in the
			// vault readable by any process that can reach the loopback port. The capability
			// report says so too; a Notice says it to the person holding the vault.
			if (value === true) {
				new Notice(
					'The API is now serving your vault to any local process: no credential is required yet.',
				);
			}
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
		return [this.statusGroup(), this.serverGroup(), this.featuresGroup(), this.diagnosticsGroup()];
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
					name: 'Enable the API server',
					desc:
						'Off by default. When on, this plugin listens for agent requests. Agents are not ' +
						'browsers and cannot read anything until they hold a credential, but the port is ' +
						'open from the moment this is switched on.',
					aliases: ['rest', 'listener', 'http'],
					control: { type: 'toggle' as const, key: 'restEnabled', defaultValue: false },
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
		return this.plugin.settings.restEnabled
			? 'Not running. The server is enabled but no listener is bound.'
			: 'Off. Enable the server above to let agents reach this vault.';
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
					'Detected plugins',
					Object.entries(status)
						.map(([id, present]) => `${id}: ${present ? 'found' : 'not installed'}`)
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
			items: FEATURE_TOGGLES.map((toggle) => {
				const capability = report.features.find((entry) => entry.id === toggle.id);
				const missing = capability?.missing_dependencies ?? [];
				const notes = [`Requires ${toggle.scopes.join(', ')}.`];

				if (!toggle.hotReloadable) {
					notes.push('Changing this takes effect after a plugin reload.');
				}
				if (missing.length > 0) {
					notes.push(`Unavailable until ${missing.join(', ')} is installed.`);
				}

				return {
					name: toggle.label,
					desc: `${toggle.description} ${notes.join(' ')}`,
					aliases: [toggle.id],
					control: {
						type: 'toggle' as const,
						key: featureKey(toggle.id),
						defaultValue: false,
					},
				};
			}),
		};
	}

	private diagnosticsGroup(): SettingDefinitionItem {
		return {
			type: 'group',
			heading: 'Diagnostics',
			items: [
				{
					name: 'Debug logging',
					desc: 'Write plugin diagnostics to the developer console. Request transcripts are never logged.',
					control: { type: 'toggle' as const, key: 'debugLogging', defaultValue: false },
				},
			],
		};
	}
}
