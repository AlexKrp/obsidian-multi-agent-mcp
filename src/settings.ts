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
		return undefined;
	}

	/** Persist a control's new value. */
	override setControlValue(key: string, value: unknown): Promise<void> {
		const feature = featureIdFromKey(key);
		if (feature) {
			return this.plugin.setFeatureEnabled(feature, value === true);
		}
		if (key === 'debugLogging') {
			this.plugin.settings = {
				...this.plugin.settings,
				debugLogging: value === true,
			};
			return this.plugin.saveSettings();
		}
		return Promise.resolve();
	}

	override getSettingDefinitions(): SettingDefinitionItem[] {
		return [this.statusGroup(), this.featuresGroup(), this.diagnosticsGroup()];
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
