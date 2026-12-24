/**
 * The Obsidian implementation of the `DependencyProbe` port.
 *
 * The port is declared in `src/core/dependencies.ts` precisely so that core never reaches
 * for `app.plugins`, and this is the one file allowed to. It is the whole reason the port
 * exists rather than a direct read at each call site: `app.plugins` is an undocumented,
 * mutable object, and an integration is exactly the kind of thing that has to survive a
 * third-party update in one file.
 *
 * ## `app.plugins` is guarded three ways, and all three matter
 *
 * - `enabledPlugins` is a `Set<string>` of ids the *user* has enabled. A plugin can be
 *   installed and disabled, and a feature gated on an installed-but-disabled plugin would
 *   be gated on something that cannot work.
 * - The plugin object itself must exist. Being in `enabledPlugins` does not guarantee the
 *   plugin finished loading, and a plugin that threw during `onload` can leave an entry
 *   that never becomes a usable object.
 * - The plugin must actually expose something. For Smart Connections the adapter is
 *   looked up rather than assumed, because "installed" and "exposes the API this feature
 *   calls" are different facts and only the second one makes a feature work.
 *
 * ## What is deliberately absent
 *
 * No cache. `docs/transport.md`'s hot-application rule applies here too: a user enabling
 * Smart Connections mid-session must be reflected without reloading the plugin, and a
 * cached probe is a lie with a timestamp on it. `src/core/dependencies.ts` specifies
 * `status()` as per-request for exactly this reason, and this implementation honours it —
 * it is a property read and a `typeof` check, which is cheaper than the staleness bug it
 * avoids.
 *
 * This module imports nothing from `obsidian` beyond the types it names, so it bundles and
 * type-checks with no editor running.
 */

import type { App } from 'obsidian';

import type { DependencyStatus, DependencyProbe } from '../core/dependencies.js';
import type { PluginDependency } from '../toggles.js';

/**
 * The plugin id each dependency is published under.
 *
 * A table rather than a computed string, because these are third-party names this project
 * does not control: a typo in a derived id would report a plugin the user has installed as
 * absent, which is a wrong answer in the direction that makes a working feature look broken.
 */
const PLUGIN_IDS: Readonly<Record<PluginDependency, string>> = Object.freeze({
	'smart-connections': 'smart-connections',
	templater: 'templater-obsidian',
	dataview: 'dataview',
	'periodic-notes': 'periodic-notes',
});

/**
 * What counts as "this dependency is usable", per dependency.
 *
 * Presence alone is not availability. The case that matters is the `search` feature, which is
 * registered but **not served in v1**: the plugin can be installed, enabled, and loaded while
 * nothing in this build calls it, so treating "installed" as "a feature works" would be a probe
 * answering a question nobody asked. The check is therefore structural — "does the object expose
 * something" — and it is deliberately *not* a version comparison: version support is open decision
 * 2 in `docs/open-decisions.md` and is not asserted yet, so asserting it here would be inventing a
 * compatibility claim the project has not made.
 */
type AvailabilityProbe = (plugin: unknown) => boolean;

/** A plugin object is usable when it is an object with at least one own member. */
function exposesSomething(plugin: unknown): boolean {
	if (typeof plugin !== 'object' || plugin === null) {
		return false;
	}
	// An empty object is what a plugin that threw during onload tends to leave behind, and
	// it is the one shape that looks present and cannot work.
	return Object.keys(plugin).length > 0;
}

const AVAILABILITY: Readonly<Record<PluginDependency, AvailabilityProbe>> = Object.freeze({
	'smart-connections': exposesSomething,
	templater: exposesSomething,
	dataview: exposesSomething,
	'periodic-notes': exposesSomething,
});

/** Every dependency this project knows about, so a miss cannot silently shrink the record. */
const ALL_DEPENDENCIES: readonly PluginDependency[] = Object.freeze([
	'smart-connections',
	'templater',
	'dataview',
	'periodic-notes',
]);

/**
 * Whether one dependency is present, enabled, and usable.
 *
 * Every step short-circuits, so a missing `plugins` registry answers `false` rather than
 * throwing. That matters because this runs per request: a probe that throws inside the
 * check chain would turn "Smart Connections is not installed" into an `INTERNAL_ERROR` on
 * every single request, which is the opposite of a degraded-but-working API.
 */
function isAvailable(plugins: unknown, dependency: PluginDependency): boolean {
	if (typeof plugins !== 'object' || plugins === null) {
		return false;
	}

	const registry = plugins as PluginRegistry;
	if (!(registry.enabledPlugins instanceof Set)) {
		return false;
	}
	if (!registry.enabledPlugins.has(PLUGIN_IDS[dependency])) {
		return false;
	}

	const loaded = registry.plugins;
	if (typeof loaded !== 'object' || loaded === null) {
		return false;
	}

	return AVAILABILITY[dependency]((loaded as Readonly<Record<string, unknown>>)[PLUGIN_IDS[dependency]]);
}

/**
 * The running plugin behind a dependency, or null. Its shape is the caller's to check.
 *
 * It does not ask `enabledPlugins`: a plugin can run without being listed there, as when another plugin
 * starts it later, and a guard against what a plugin does must hold then too.
 */
export function pluginOf(app: App, dependency: PluginDependency): object | null {
	const { plugins } = app as unknown as { readonly plugins?: { readonly plugins?: Readonly<Record<string, object>> } };
	return plugins?.plugins?.[PLUGIN_IDS[dependency]] ?? null;
}

/** A probe over a live `App`, reporting every dependency this project knows about. */
export function createObsidianDependencyProbe(app: App): DependencyProbe {
	// `App` does not declare `plugins` in `obsidian.d.ts` — it is an internal, and the whole
	// reason this file exists is to be the one place that knows it. Read through a structural
	// type rather than casting `app` to `any`, so a rename upstream is a compile error here and
	// nowhere else.
	//
	// Read **per call**, not captured once: the probe is specified as per-request so a user
	// enabling a plugin mid-session is reflected without a reload, and holding the registry
	// would quietly turn that into a load-time snapshot.
	return {
		status(): DependencyStatus {
			const plugins = (app as unknown as { readonly plugins?: unknown }).plugins;

			// Built from the full list rather than by mutating a shared constant, so a
			// caller cannot corrupt the record for every later request.
			const status: Record<string, boolean> = {};
			for (const dependency of ALL_DEPENDENCIES) {
				status[dependency] = isAvailable(plugins, dependency);
			}
			return Object.freeze(status);
		},
	};
}

/**
 * The shape of `app.plugins` this module relies on.
 *
 * Every member is optional and the object is checked at runtime before use, because
 * `isAvailable` must answer `false` — never throw — when Obsidian's internals do not match.
 * This runs on the request path: a probe that threw would turn "Smart Connections is not
 * installed" into an `INTERNAL_ERROR` on every request.
 */
interface PluginRegistry {
	readonly enabledPlugins?: unknown;
	readonly plugins?: unknown;
}