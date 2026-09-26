import { describe, expect, it } from 'vitest';

import {
	CORE_CAPABILITIES,
	FEATURE_IDS,
	FEATURE_TOGGLES,
	findToggle,
	isFeatureEnabled,
	requireToggle,
	sanitiseFeatureIds,
	unknownFeatureIds,
	type FeatureId,
} from '../../src/toggles.js';

describe('feature toggle registry', () => {
	it('exposes a unique id per feature', () => {
		expect(new Set(FEATURE_IDS).size).toBe(FEATURE_IDS.length);
	});

	it('defaults every feature to off', () => {
		for (const toggle of FEATURE_TOGGLES) {
			expect(toggle.defaultEnabled, `${toggle.id} must default to off`).toBe(false);
		}
	});

	it('derives FEATURE_IDS from the registry rather than a second list', () => {
		expect([...FEATURE_IDS].sort()).toEqual(FEATURE_TOGGLES.map((t) => t.id).sort());
	});

	it('declares at least one scope for every feature', () => {
		for (const toggle of FEATURE_TOGGLES) {
			expect(toggle.scopes.length, `${toggle.id} needs a scope`).toBeGreaterThan(0);
		}
	});

	it('keeps the core surface out of the toggle registry', () => {
		for (const capability of CORE_CAPABILITIES) {
			expect(FEATURE_IDS).not.toContain(capability);
		}
	});

	it('resolves a known toggle and rejects an unknown one', () => {
		expect(findToggle('search')?.label).toBe('Semantic search');
		expect(findToggle('not-a-feature')).toBeUndefined();
		expect(() => requireToggle('not-a-feature' as FeatureId)).toThrow(
			/unregistered feature toggle/,
		);
	});

	it('reports only enabled ids', () => {
		expect(isFeatureEnabled('search', [])).toBe(false);
		expect(isFeatureEnabled('search', ['search'])).toBe(true);
	});

	it('ignores stale ids from a hand-edited settings file', () => {
		expect(unknownFeatureIds(['search', 'legacy-thing'])).toEqual(['legacy-thing']);
		expect(sanitiseFeatureIds(['search', 'legacy-thing'])).toEqual(['search']);
	});

	it('returns sanitised ids in registry order', () => {
		const order = FEATURE_TOGGLES.map((toggle) => toggle.id);
		expect(sanitiseFeatureIds(['delete', 'search'])).toEqual(
			order.filter((id) => id === 'search' || id === 'delete'),
		);
	});
});
