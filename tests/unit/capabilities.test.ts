import { describe, expect, it } from 'vitest';

import { buildCapabilityReport } from '../../src/core/capabilities/service.js';
import { NO_DEPENDENCIES, staticProbe, type DependencyStatus } from '../../src/core/dependencies.js';
import { assertFeatureEnabled, requireFeature, type GateContext } from '../../src/core/features/gate.js';
import { ApiError } from '../../src/types.js';
import { FEATURE_TOGGLES, type FeatureId } from '../../src/toggles.js';

const ALL_AVAILABLE: DependencyStatus = {
	'smart-connections': true,
	templater: true,
	dataview: true,
	'periodic-notes': true,
};

const gate = (enabled: FeatureId[], dependencies = NO_DEPENDENCIES): GateContext => ({
	enabled,
	dependencies,
});

describe('feature gate', () => {
	it('rejects a disabled feature with FEATURE_DISABLED, not a 404', () => {
		try {
			assertFeatureEnabled('search', gate([]));
			expect.unreachable('expected the gate to reject a disabled feature');
		} catch (error) {
			expect(error).toBeInstanceOf(ApiError);
			const api = error as ApiError;
			expect(api.code).toBe('FEATURE_DISABLED');
			expect(api.retryable).toBe(false);
			expect(api.recovery?.action).toBe('enable_feature');
			expect(api.recovery?.parameters).toEqual({ feature: 'search' });
		}
	});

	it('rejects an enabled feature whose plugin is missing', () => {
		try {
			requireFeature('search', gate(['search'], NO_DEPENDENCIES));
			expect.unreachable('expected the gate to reject a missing dependency');
		} catch (error) {
			const api = error as ApiError;
			expect(api.code).toBe('INTEGRATION_UNAVAILABLE');
			expect(api.details).toEqual({
				feature: 'search',
				missing_dependencies: ['smart-connections'],
			});
		}
	});

	it('admits a feature that is both enabled and satisfied', () => {
		const toggle = requireFeature('search', gate(['search'], ALL_AVAILABLE));
		expect(toggle.id).toBe('search');
	});

	it('admits a dependency-free feature without any plugin installed', () => {
		expect(requireFeature('delete', gate(['delete'], NO_DEPENDENCIES)).id).toBe('delete');
	});
});

describe('capability report', () => {
	const report = (enabled: FeatureId[], dependencies = NO_DEPENDENCIES) =>
		buildCapabilityReport({ enabled, dependencies, pluginVersion: '0.0.0' });

	it('always advertises the core surface', () => {
		expect(report([]).core).toContain('capabilities');
		expect(report([]).core).toContain('note-read');
	});

	it('lists every feature in the registry', () => {
		expect(report([]).features.map(({ id }) => id)).toEqual(FEATURE_TOGGLES.map(({ id }) => id));
	});

	it('marks an untouched feature disabled with a reason', () => {
		const search = report([]).features.find((f) => f.id === 'search');
		expect(search?.enabled).toBe(false);
		expect(search?.unavailable_reason).toBe('FEATURE_DISABLED');
	});

	it('distinguishes "off" from "on but blocked"', () => {
		const search = report(['search']).features.find((f) => f.id === 'search');
		expect(search?.enabled).toBe(true);
		expect(search?.unavailable_reason).toBe('INTEGRATION_UNAVAILABLE');
		expect(search?.missing_dependencies).toEqual(['smart-connections']);
	});

	it('reports a feature as fully available once satisfied', () => {
		const search = report(['search'], ALL_AVAILABLE).features.find((f) => f.id === 'search');
		expect(search?.unavailable_reason).toBeNull();
		expect(search?.missing_dependencies).toEqual([]);
	});

	it('surfaces the scopes a caller needs', () => {
		const commands = report([]).features.find((f) => f.id === 'commands');
		expect(commands?.required_scopes).toEqual(['commands:execute']);
	});

	it('carries the plugin and API version', () => {
		const built = buildCapabilityReport({
			enabled: [],
			dependencies: NO_DEPENDENCIES,
			pluginVersion: '1.2.3',
		});
		expect(built.api_version).toBe('v1');
		expect(built.plugin_version).toBe('1.2.3');
	});

	it('works against an injected probe', () => {
		const probe = staticProbe(ALL_AVAILABLE);
		expect(probe.status()['smart-connections']).toBe(true);
	});
});
