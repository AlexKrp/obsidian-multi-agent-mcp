/**
 * The dependency port.
 *
 * Feature availability depends on third-party plugins. This module declares the
 * *interface* the core needs; `src/integrations/` supplies the implementations
 * that are allowed to read `app.plugins.*`. Nothing else may reach for those
 * internals, and nothing here imports `obsidian`, so the core stays testable
 * without a running Obsidian.
 */

import type { PluginDependency } from '../toggles.js';

export type DependencyStatus = Readonly<Record<PluginDependency, boolean>>;

export interface RequiredPlugin {
	readonly name: string;
	/** The oldest version that `task e2e:check` passed with. */
	readonly minVersion: string;
	/** Its page in Obsidian's plugin directory, where the user can install it. */
	readonly url: string;
}

export const REQUIRED_PLUGINS: Readonly<Record<PluginDependency, RequiredPlugin>> = Object.freeze({
	'smart-connections': { name: 'Smart Connections', minVersion: '4.7.2', url: 'https://community.obsidian.md/plugins/smart-connections' },
	templater: { name: 'Templater', minVersion: '2.25.0', url: 'https://community.obsidian.md/plugins/templater-obsidian' },
	dataview: { name: 'Dataview', minVersion: '0.5.68', url: 'https://community.obsidian.md/plugins/dataview' },
});

/** Every dependency reported as absent. The safe default before integrations land. */
export const NO_DEPENDENCIES: DependencyStatus = Object.freeze({
	'smart-connections': false,
	templater: false,
	dataview: false,
});

export interface DependencyProbe {
	/**
	 * Current availability of each third-party plugin. Called per request rather
	 * than cached, so a user enabling Smart Connections mid-session is reflected
	 * without a plugin reload.
	 */
	status(): DependencyStatus;
}

/** A probe that reports everything unavailable, for tests and pre-integration use. */
export const staticProbe = (status: DependencyStatus): DependencyProbe => ({
	status: () => status,
});

/** Dependencies a feature needs that are not currently available. */
export function missingDependencies(
	required: readonly PluginDependency[],
	status: DependencyStatus,
): PluginDependency[] {
	return required.filter((dependency) => !status[dependency]);
}
