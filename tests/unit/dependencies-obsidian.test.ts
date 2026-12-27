import { describe, expect, it } from 'vitest';

import { createObsidianDependencyProbe } from '../../src/integrations/dependencies-obsidian.js';
import { NO_DEPENDENCIES } from '../../src/core/dependencies.js';
import { PLUGIN_DEPENDENCIES } from '../../src/toggles.js';
import type { App } from 'obsidian';

/**
 * The dependency probe over a fake `app.plugins`.
 *
 * The probe is the only file allowed to reach `app.plugins`, which is exactly why it needs its
 * own tests: an unguarded read here would throw on the request path and turn "Smart Connections
 * is not installed" into an `INTERNAL_ERROR` on every single request.
 *
 * The fake is built structurally rather than through `MockApp`, because `MockApp` models the
 * *vault* — the surface a plugin actually uses — and `plugins` is an internal that appears in no
 * `.d.ts` at all. That absence is the reason this adapter exists.
 */

type FakeApp = Record<string, unknown>;

/** A loaded plugin: an object with at least one member, which is what "usable" means. */
function loadedPlugin(name = 'index.js'): Record<string, unknown> {
	return { [name]: () => undefined };
}

function appWith(enabled: readonly string[], loaded: Readonly<Record<string, unknown>>): FakeApp {
	return { plugins: { enabledPlugins: new Set(enabled), plugins: loaded } };
}

/** The probe takes an `App`, but reads it structurally; this is the cast that says so once. */
function probeFor(app: FakeApp) {
	return createObsidianDependencyProbe(app as unknown as App);
}

describe('availability', () => {
	it('reports a plugin that is installed, enabled, and has loaded', () => {
		const probe = probeFor(appWith(['dataview'], { dataview: loadedPlugin() }));

		expect(probe.status()['dataview']).toBe(true);
	});

	it('reports absent when it is installed but not enabled', () => {
		// Enabled-ness is the user's choice and is checked separately from installation: a
		// feature gated on an installed-but-disabled plugin would be gated on something that
		// cannot work.
		const probe = probeFor(appWith([], { dataview: loadedPlugin() }));

		expect(probe.status()['dataview']).toBe(false);
	});

	it('reports absent when the plugin object is missing despite being enabled', () => {
		const probe = probeFor(appWith(['dataview'], {}));

		expect(probe.status()['dataview']).toBe(false);
	});

	it('reports absent for a plugin object that loaded empty', () => {
		// The shape a plugin that threw during onload tends to leave behind: present, enabled,
		// and incapable of doing anything. Reporting it as available would gate a feature on
		// something that cannot work.
		const probe = probeFor(appWith(['smart-connections'], { 'smart-connections': {} }));

		expect(probe.status()['smart-connections']).toBe(false);
	});

	it('uses each dependency own published plugin id, not a derived one', () => {
		// Templater publishes itself as `templater-obsidian`. A computed id would report an
		// installed plugin as absent, which is a wrong answer in the direction that makes a
		// working feature look broken.
		const probe = probeFor(appWith(['templater-obsidian'], { 'templater-obsidian': loadedPlugin() }));

		expect(probe.status().templater).toBe(true);
	});

	it('reports absent for `templater` under its own short name', () => {
		const probe = probeFor(appWith(['templater'], { templater: loadedPlugin() }));

		expect(probe.status().templater).toBe(false);
	});
});

describe('degrading rather than throwing', () => {
	// Each of these runs on the request path. A probe that throws inside the check chain turns a
	// missing plugin into an INTERNAL_ERROR for every request, which is the opposite of a
	// degraded-but-working API.
	it('reports everything absent when there is no plugins registry', () => {
		expect(probeFor({}).status()).toEqual(NO_DEPENDENCIES);
	});

	it('reports everything absent when plugins is not an object', () => {
		expect(probeFor({ plugins: 'not a registry' }).status()).toEqual(NO_DEPENDENCIES);
		expect(probeFor({ plugins: null }).status()).toEqual(NO_DEPENDENCIES);
	});

	it('reports everything absent when enabledPlugins is not a Set', () => {
		// An array would answer `has` differently and silently report nothing enabled, so the
		// type is checked rather than duck-typed.
		const probe = probeFor({ plugins: { enabledPlugins: ['dataview'], plugins: { dataview: loadedPlugin() } } });

		expect(probe.status()).toEqual(NO_DEPENDENCIES);
	});

	it('reports everything absent when the loaded map is missing', () => {
		const probe = probeFor({ plugins: { enabledPlugins: new Set(['dataview']) } });

		expect(probe.status()).toEqual(NO_DEPENDENCIES);
	});

	it('reports everything absent when a plugin entry is null rather than an object', () => {
		const probe = probeFor(appWith(['dataview'], { dataview: null }));

		expect(probe.status()['dataview']).toBe(false);
	});

	it('never throws, whatever it is handed', () => {
		const hostile: FakeApp[] = [
			{},
			{ plugins: 0 },
			{ plugins: [] },
			{ plugins: { enabledPlugins: new Set(), plugins: 'nope' } },
			{ plugins: { enabledPlugins: new Set(['dataview']), plugins: 7 } },
		];

		for (const app of hostile) {
			expect(() => probeFor(app).status()).not.toThrow();
		}
	});
});

describe('shape and freshness', () => {
	it('answers for every dependency this project knows about', () => {
		const status = probeFor({}).status();

		// A miss here would silently shrink the record, and `GET /v1/capabilities` would stop
		// listing a feature rather than reporting it unavailable.
		expect(Object.keys(status).sort()).toEqual([...PLUGIN_DEPENDENCIES].sort());
	});

	it('is not cached, so enabling a plugin mid-session is reflected', () => {
		// docs/internal/transport.md's hot-application rule applies to dependencies as much as to
		// toggles. A cached probe is a lie with a timestamp on it.
		const probe = probeFor(appWith([], { dataview: loadedPlugin() }));
		expect(probe.status()['dataview']).toBe(false);

		const after = probeFor(appWith(['dataview'], { dataview: loadedPlugin() }));
		expect(after.status()['dataview']).toBe(true);
	});

	it('does not hand out a record a caller could corrupt for later requests', () => {
		const probe = probeFor(appWith(['dataview'], { dataview: loadedPlugin() }));
		const first = probe.status();

		// Frozen, so one caller cannot turn a live status into a lie for the next request.
		expect(Object.isFrozen(first)).toBe(true);
		expect(() => {
			(first as Record<string, boolean>)['dataview'] = false;
		}).toThrow();
		expect(probe.status()['dataview']).toBe(true);
	});

	it('returns a fresh record each call rather than a shared one', () => {
		const probe = probeFor(appWith(['dataview'], { dataview: loadedPlugin() }));

		expect(probe.status()).not.toBe(probe.status());
	});
});