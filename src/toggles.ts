/**
 * The feature toggle registry — the organizing principle for capability.
 *
 * The API is split into a small always-on **core** (the response envelope and
 * stable error codes, `GET /v1/capabilities`, health and status, note read,
 * revision read, and audit query) and **N toggleable features**. Every feature
 * here defaults to off; enabling one is a deliberate act.
 *
 * This module deliberately imports nothing from `obsidian`, so the registry and its
 * rules can be unit tested without an Obsidian runtime. Its one import is the canonical
 * scope union from `./core/auth/scopes.js`, which itself imports nothing — so the
 * "no runtime dependency" property holds, and a misspelled scope is a compile error
 * rather than something only `task contract:check` would notice later.
 *
 * It is the single source of truth: settings, the capabilities report, and the
 * settings UI all read from here rather than from ad-hoc `if (settings.x)` checks.
 *
 * See AGENTS.md, section "Core + N features", for the eight rules these
 * declarations enforce.
 */

import type { Scope } from './core/auth/scopes.js';

/** Third-party plugins whose presence gates a feature. */
export const PLUGIN_DEPENDENCIES = [
	'smart-connections',
	'templater',
	'dataview',
	'periodic-notes',
] as const;

export type PluginDependency = (typeof PLUGIN_DEPENDENCIES)[number];

/**
 * Every feature id, and the single source of truth for the `FeatureId` type.
 *
 * The id list is declared separately from the registry because deriving the type
 * from the registry would make the type circular in itself. A unit test asserts
 * that the two agree, so they cannot drift.
 */
export const FEATURE_IDS = [
	'search',
	'context',
	'changes',
	'templates',
	'commands',
	'dataview',
	'delete',
	'events',
	'legacy-adapter',
	'workspace',
] as const;

export type FeatureId = (typeof FEATURE_IDS)[number];

export interface FeatureToggle {
	readonly id: FeatureId;
	/** Sentence case, per the Obsidian UI guidelines. */
	readonly label: string;
	readonly description: string;
	/**
	 * Typed as the literal `false` on purpose: declaring a feature that defaults to
	 * on is a compile error, not a review comment someone can miss.
	 */
	readonly defaultEnabled: false;
	/**
	 * Credential scopes a caller must hold to use this feature.
	 *
	 * Typed as `Scope` rather than `string` so a misspelled scope is a compile error.
	 * `task contract:check` check 5 validates the same relationship at runtime, but a
	 * gate that only fails when it runs is the weaker of the two: it catches a bad scope
	 * after it is written, and the type catches it while it is.
	 */
	readonly scopes: readonly Scope[];
	readonly dependencies: readonly PluginDependency[];
	/**
	 * Whether toggling this feature takes effect without a plugin reload. Features
	 * that cannot hot-apply must be surfaced as "reload required" in the settings
	 * UI rather than silently waiting for a restart.
	 */
	readonly hotReloadable: boolean;
	/** Reserved for a later version. Not offered in settings, because switching it on would do nothing. */
	readonly planned?: true;
}

export const FEATURE_TOGGLES: readonly FeatureToggle[] = [
	{
		id: 'search',
		label: 'Semantic search',
		/**
		 * Says plainly that this build does not serve it.
		 *
		 * **Registered but not served in v1**, and the description is where that has to be honest.
		 * The id stays so a stored setting and the capability vocabulary remain stable when the
		 * feature arrives, but a description promising similarity search over an index this build has
		 * no way to produce would be the same defect as a declared-but-unreachable route: an agent
		 * reads `/v1/capabilities`, sees the feature, enables it, and gets `OPERATION_NOT_FOUND`.
		 *
		 * The settings UI renders this string verbatim, so "Not available in this version" reaches
		 * the person who would otherwise wonder why enabling it does nothing.
		 */
		description:
			'Similarity search over a semantic index. Not available in this version: v1 searches are ' +
			'lexical and metadata only, served by Obsidian itself with no plugin and no index. Enabling ' +
			'this has no effect until the retrieval index lands.',
		defaultEnabled: false,
		scopes: ['search:read'],
		dependencies: ['smart-connections'],
		hotReloadable: true,
		planned: true,
	},
	{
		id: 'context',
		label: 'Context assembly',
		description: 'Bounded retrieval of related notes for agent context budgets.',
		defaultEnabled: false,
		scopes: ['vault:read', 'search:read'],
		/**
		 * **Empty, and that is the correction.**
		 *
		 * This entry once declared `dependencies: ['smart-connections']`, which contradicted
		 * docs/context-retrieval.md: "Context retrieval is **core**. It is built from note
		 * content, properties, headings, links, and backlinks — none of which require a
		 * third-party plugin." Phase 1 is zero-plugin by definition, so the declared
		 * dependency gated a core route behind a plugin that will never be installed in the
		 * configuration this endpoint exists to serve.
		 *
		 * The service had already worked around it — `src/core/context/service.ts` called
		 * `assertFeatureEnabled` rather than `requireFeature` and documented why — which
		 * left the registry as the single place still carrying the error. Correcting it here
		 * is what lets that service use the whole-feature gate.
		 *
		 * **`search:read` is retained deliberately.** It is a *scope*, not a dependency: a
		 * credential without it may not assemble context, because assembling context is
		 * retrieval. Scope and plugin availability answer different questions, so both stay.
		 *
		 * Only the future `similar` expansion needs Smart Connections, and that is gated by
		 * the `search` toggle, which does declare it.
		 */
		dependencies: [],
		hotReloadable: true,
	},
	{
		id: 'changes',
		label: 'Change notes',
		description:
			'Let agents with a writer credential create, edit, and move notes. Every change is recorded and can ' +
			'be undone. The earlier text of a changed note is kept on this computer, outside the vault, for up ' +
			'to 90 days.',
		defaultEnabled: false,
		scopes: ['vault:create', 'vault:update', 'metadata:write'],
		dependencies: [],
		hotReloadable: true,
	},
	{
		id: 'templates',
		label: 'Template execution',
		description: 'Run Templater templates. Hands caller text to Templater, so it is opt-in.',
		defaultEnabled: false,
		scopes: ['templates:execute'],
		dependencies: ['templater'],
		hotReloadable: true,
		planned: true,
	},
	{
		id: 'commands',
		label: 'Command execution',
		description: 'Invoke Obsidian commands by id. Requires an explicit command allowlist.',
		defaultEnabled: false,
		scopes: ['commands:execute'],
		dependencies: [],
		hotReloadable: true,
		planned: true,
	},
	{
		id: 'dataview',
		label: 'Dataview queries',
		description: 'Run Dataview queries and return their results.',
		defaultEnabled: false,
		scopes: ['search:read'],
		dependencies: ['dataview'],
		hotReloadable: true,
		planned: true,
	},
	{
		id: 'delete',
		label: 'Delete notes',
		description:
			'Let the same agents delete notes too. Needs "Change notes". A deleted note goes to the trash you ' +
			'chose in Obsidian, and can be undone. A writer credential made before this version cannot delete.',
		defaultEnabled: false,
		scopes: ['vault:delete'],
		dependencies: [],
		hotReloadable: true,
	},
	{
		id: 'events',
		label: 'Change events',
		description: 'Stream vault change notifications over server-sent events.',
		defaultEnabled: false,
		scopes: ['vault:read'],
		dependencies: [],
		hotReloadable: false,
		planned: true,
	},
	{
		id: 'legacy-adapter',
		label: 'Legacy API adapter',
		description:
			'Expose the previous /vault/* contract under /legacy for migration. Not part of v1.',
		defaultEnabled: false,
		scopes: ['vault:read', 'vault:update'],
		dependencies: [],
		hotReloadable: false,
		planned: true,
	},
	{
		id: 'workspace',
		label: 'Open notes',
		description:
			'Let agents see which notes you have open, and open a note for you. Opening one changes what is on ' +
			'your screen and where your typing goes.',
		defaultEnabled: false,
		scopes: ['vault:read'],
		dependencies: [],
		hotReloadable: true,
	},
] as const satisfies readonly FeatureToggle[];

/** The always-on surface. These are not toggles and cannot be disabled. */
export const CORE_CAPABILITIES = [
	'response-envelope',
	'capabilities',
	'health',
	'note-read',
	'revision-read',
	'audit-read',
] as const;

export type CoreCapability = (typeof CORE_CAPABILITIES)[number];

const TOGGLES_BY_ID = new Map<FeatureId, FeatureToggle>(
	FEATURE_TOGGLES.map((toggle) => [toggle.id, toggle]),
);

/** Look up a registry entry. Returns undefined for an unknown id. */
export function findToggle(id: string): FeatureToggle | undefined {
	return TOGGLES_BY_ID.get(id as FeatureId);
}

/** The toggle for an id, throwing rather than returning undefined. */
export function requireToggle(id: FeatureId): FeatureToggle {
	const toggle = TOGGLES_BY_ID.get(id);
	if (!toggle) {
		throw new Error(`unregistered feature toggle: ${id}`);
	}
	return toggle;
}

/**
 * Whether a feature is currently on. Unknown ids in the stored list are ignored
 * rather than trusted, so a stale setting can never enable a feature that no
 * longer exists in the registry.
 */
export function isFeatureEnabled(id: FeatureId, enabled: readonly FeatureId[]): boolean {
	return enabled.includes(id);
}

/** Ids that are not in the registry, which indicates a stale or hand-edited setting. */
export function unknownFeatureIds(enabled: readonly string[]): string[] {
	return enabled.filter((id) => !TOGGLES_BY_ID.has(id as FeatureId));
}

/** Keep only recognised ids, preserving registry order. */
export function sanitiseFeatureIds(enabled: readonly string[]): FeatureId[] {
	return FEATURE_IDS.filter((id) => enabled.includes(id));
}
