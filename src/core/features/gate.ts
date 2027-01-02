/**
 * The feature gate.
 *
 * Toggle enforcement lives here, in the core service layer, and nowhere else.
 * That is deliberate: if the check sat in a route handler or an MCP tool, the two
 * adapters could disagree about whether a feature is on, and an agent would get
 * different answers from HTTP and MCP for the same capability.
 *
 * A gate failure is always a typed `ApiError`, never a 404, an empty result, or
 * a partial response. See AGENTS.md, rule 3 of "Core + N features".
 */

import { ApiError } from '../../errors.js';
import { requireToggle, type FeatureId } from '../../toggles.js';
import { missingDependencies, REQUIRED_PLUGINS, type DependencyStatus } from '../dependencies.js';

export interface GateContext {
	/** Feature ids the user has enabled. */
	readonly enabled: readonly FeatureId[];
	readonly dependencies: DependencyStatus;
}

/** Throws `FEATURE_DISABLED` when the feature's toggle is off. */
export function assertFeatureEnabled(id: FeatureId, context: GateContext): void {
	if (context.enabled.includes(id)) {
		return;
	}
	const toggle = requireToggle(id);
	throw new ApiError(
		'FEATURE_DISABLED',
		`The "${toggle.label}" feature is disabled. Only the user can switch it on, in Obsidian settings → Multi-Agent MCP → Features. ` +
			'Tell them if the task needs it. Otherwise go on without it.',
		{
			retryable: false,
			recovery: {
				action: 'enable_feature',
				parameters: { feature: id },
			},
			details: { feature: id },
		},
	);
}

/** Throws `INTEGRATION_UNAVAILABLE` when a required plugin is missing. */
export function assertDependenciesAvailable(id: FeatureId, context: GateContext): void {
	const toggle = requireToggle(id);
	const missing = missingDependencies(toggle.dependencies, context.dependencies);
	if (missing.length === 0) {
		return;
	}
	const needed = missing.map((id) => `${REQUIRED_PLUGINS[id].name} ${REQUIRED_PLUGINS[id].minVersion} or newer (${REQUIRED_PLUGINS[id].url})`);
	throw new ApiError(
		'INTEGRATION_UNAVAILABLE',
		`The "${toggle.label}" feature requires ${needed.join(', ')}. Only the user can install, update, or enable it, in Obsidian. ` +
			'Tell them if the task needs it. Otherwise go on without it.',
		{
			retryable: false,
			details: { feature: id, missing_dependencies: missing },
		},
	);
}

/**
 * The check a feature service calls before doing any work: the toggle must be on
 * *and* its dependencies present. Returns the toggle so the caller can read its
 * scopes without a second lookup.
 */
export function requireFeature(id: FeatureId, context: GateContext) {
	assertFeatureEnabled(id, context);
	assertDependenciesAvailable(id, context);
	return requireToggle(id);
}
