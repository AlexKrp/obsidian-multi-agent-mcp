/**
 * The capability report behind `GET /v1/capabilities` and the settings UI.
 *
 * Rule 4 of the core + N model: enabled state must be *visible*. An agent must
 * be able to discover every feature, its state, the credentials it needs, and the
 * reason it is unavailable — before calling it, not after a confusing failure.
 *
 * This is a pure function over injected state, so it needs no Obsidian runtime.
 */

import { API_VERSION } from '../../types.js';
import {
	CORE_CAPABILITIES,
	FEATURE_TOGGLES,
	type CoreCapability,
	type FeatureId,
	type PluginDependency,
} from '../../toggles.js';
import { missingDependencies, type DependencyStatus } from '../dependencies.js';

/** Why a feature cannot be used right now. Null when it can. */
export type UnavailableReason = 'FEATURE_DISABLED' | 'INTEGRATION_UNAVAILABLE' | 'JOURNAL_UNAVAILABLE';

export interface FeatureCapability {
	readonly id: FeatureId;
	readonly label: string;
	readonly description: string;
	readonly enabled: boolean;
	/** Present only while the feature cannot be used. */
	readonly unavailable_reason: UnavailableReason | null;
	readonly missing_dependencies: readonly PluginDependency[];
	readonly required_scopes: readonly string[];
	readonly hot_reloadable: boolean;
}

export interface CapabilityReport {
	readonly api_version: string;
	readonly plugin_version: string;
	readonly core: readonly CoreCapability[];
	readonly features: readonly FeatureCapability[];
}

export interface CapabilityInput {
	readonly enabled: readonly FeatureId[];
	readonly dependencies: DependencyStatus;
	readonly pluginVersion: string;
	/** True when changes cannot be recorded, so the features that make them do not work. */
	readonly journalUnavailable?: boolean;
}

export function buildCapabilityReport(input: CapabilityInput): CapabilityReport {
	const features = FEATURE_TOGGLES.map((toggle): FeatureCapability => {
		const enabled = input.enabled.includes(toggle.id);
		const missing = missingDependencies(toggle.dependencies, input.dependencies);
		const unavailableReason: UnavailableReason | null = !enabled
			? 'FEATURE_DISABLED'
			: missing.length > 0
				? 'INTEGRATION_UNAVAILABLE'
				: input.journalUnavailable === true && (toggle.id === 'changes' || toggle.id === 'delete')
					? 'JOURNAL_UNAVAILABLE'
					: null;

		return {
			id: toggle.id,
			label: toggle.label,
			description: toggle.description,
			enabled,
			unavailable_reason: unavailableReason,
			missing_dependencies: missing,
			required_scopes: toggle.scopes,
			hot_reloadable: toggle.hotReloadable,
		};
	});

	return {
		api_version: API_VERSION,
		plugin_version: input.pluginVersion,
		core: CORE_CAPABILITIES,
		features,
	};
}
