/**
 * Agentic Obsidian — an AI-first semantic vault API for Obsidian.
 *
 * The plugin entry owns lifecycle only: settings persistence, the settings tab,
 * and the commands. It contains no vault, search, or write logic, because HTTP
 * and MCP must both sit on top of one shared core. See AGENTS.md and
 * docs/architecture.md.
 */

import { Notice, Plugin } from 'obsidian';

import { buildCapabilityReport, type CapabilityReport } from './core/capabilities/service.js';
import {
	NO_DEPENDENCIES,
	type DependencyStatus,
} from './core/dependencies.js';
import { AgenticObsidianSettingTab } from './settings.js';
import { DEFAULT_SETTINGS, type PluginSettings } from './types.js';
import {
	sanitiseFeatureIds,
	unknownFeatureIds,
	type FeatureId,
} from './toggles.js';

export default class AgenticObsidianPlugin extends Plugin {
	// Plugin declares `settings?: unknown` for exactly this purpose, so this
	// narrows it rather than shadowing it.
	override settings: PluginSettings = { ...DEFAULT_SETTINGS };

	override async onload(): Promise<void> {
		await this.loadSettings();

		this.addSettingTab(new AgenticObsidianSettingTab(this.app, this));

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
					`Agentic Obsidian ${report.api_version}: core is live, ${
						enabled.length
					} of ${report.features.length} features enabled.`,
				);
			},
		});
	}

	override onunload(): void {
		// Nothing to tear down yet. When listeners are added they must go through
		// registerEvent, and servers through this.register(), so Obsidian cleans
		// them up. Never detach open leaves here: they must reinitialise in place
		// when the plugin updates.
	}

	async loadSettings(): Promise<void> {
		// Typed field by field because the data file is user-writable: it can be
		// hand-edited, truncated, or left over from an older build.
		const stored = (await this.loadData()) as {
			features?: unknown;
			debugLogging?: unknown;
		} | null;
		const requested = Array.isArray(stored?.features)
			? stored.features.filter((value): value is string => typeof value === 'string')
			: [];

		// A hand-edited or downgraded data file can name features this build does
		// not have. Drop them instead of trusting them.
		const stale = unknownFeatureIds(requested);
		if (stale.length > 0 && this.settings.debugLogging) {
			console.warn('Agentic Obsidian: ignoring unknown feature ids', stale);
		}

		this.settings = {
			features: sanitiseFeatureIds(requested),
			debugLogging: stored?.debugLogging === true,
		};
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
	 * Availability of each third-party plugin.
	 *
	 * `src/integrations/` supplies the real probe. Until those adapters land, every
	 * dependency reports absent, which keeps dependency-gated features honestly
	 * reported as `INTEGRATION_UNAVAILABLE` instead of appearing to work.
	 */
	dependencyStatus(): DependencyStatus {
		return { ...NO_DEPENDENCIES };
	}

	capabilities(): CapabilityReport {
		return buildCapabilityReport({
			enabled: this.settings.features,
			dependencies: this.dependencyStatus(),
			pluginVersion: this.manifest.version,
		});
	}
}
