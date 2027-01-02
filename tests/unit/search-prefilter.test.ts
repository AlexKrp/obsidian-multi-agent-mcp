/**
 * The pre-filter: narrowing the candidate set without reading a byte.
 *
 * Two claims in docs/internal/concurrency.md carry this file, and both are asserted rather than
 * believed:
 *
 * - **"The metadata cache is already built and in-memory. Path prefix, tag, frontmatter
 *   property, and modification time can all narrow the candidate set with zero file reads… This
 *   is the single highest-value control and it costs nothing."** The mock harness keeps a read
 *   ledger, so "costs nothing" is `app.reads.total === 0` rather than a claim.
 * - **"A bounded, documented staleness… the response reports it."** The third block of tests
 *   builds the exact case docs/internal/search.md describes — a file whose properties changed after
 *   Obsidian indexed it — and asserts that it is *missed* and that the miss is counted and
 *   published, not hidden.
 */

import { describe, expect, it } from 'vitest';

import {
	NO_FILTERS,
	createFilters,
	describeFilterValue,
	describeFilters,
	filtersAreCacheBacked,
	hasFilters,
	normaliseTag,
	preFilter,
	propertyMatches,
	tagSatisfies,
	type PropertyFilter,
} from '../../src/core/search/prefilter.js';
import { nfcNormalise } from '../../src/core/vault/paths.js';
import { createMockApp, type MockApp, type MockFileFixture } from '../mocks/obsidian.js';
import { NORMALISE, lowerCaseNormalise, markdownListing, portsOver } from '../support/search-harness.js';

/**
 * A budget that never stops, so the existing narrowing cases exercise narrowing and
 * nothing else. The cooperative stop has its own describe block below.
 */
const BUDGET_THAT_NEVER_STOPS = {
	charge: () => true,
	stopReason: () => null,
	rateLimitOmission: () => ({ reason: 'rate_limit' as const, retry_after_ms: 250 }),
};

/** Run the pre-filter over an explicit listing, for the normal-form cases. */
function overFiles(app: MockApp, files: Parameters<typeof preFilter>[0]['files'], filters: Parameters<typeof createFilters>[0], normalise = NORMALISE) {
	return preFilter({
		files,
		structure: portsOver(app).structure,
		filters: createFilters(filters, normalise),
		normalise,
		reads: BUDGET_THAT_NEVER_STOPS,
		yieldToEventLoop: async () => undefined,
	});
}

/** The pre-filter over the vault's real listing, which is what the service does. */
function overVault(app: MockApp, input: Parameters<typeof createFilters>[0]) {
	return overFiles(app, markdownListing(app), input);
}

describe('the pre-filter costs zero file reads', () => {
	it('reads nothing at all when a filter matches nothing', async () => {
		const app = createMockApp({
			files: [
				{ path: 'Projects/Alpha.md', content: 'alpha', tags: ['#project'], properties: { status: 'active' } },
				{ path: 'Projects/Beta.md', content: 'beta', tags: ['#project'], properties: { status: 'done' } },
			],
		});

		const outcome = await overVault(app, { properties: { status: 'nonexistent' } });

		expect(outcome.candidates).toHaveLength(0);
		expect(outcome.considered).toBe(2);
		// The whole claim, measured rather than asserted: a metadata query that touched a file
		// would be a bulk read wearing a different hat.
		expect(app.reads.total).toBe(0);
		expect(app.reads.calls).toEqual([]);
	});

	it('reads nothing when it narrows 5,000 candidates to a few dozen', async () => {
		const app = createMockApp({
			files: Array.from({ length: 5000 }, (_unused, index) => ({
				path: index < 30 ? `Projects/Obsidian/Note ${String(index)}.md` : `Archive/Note ${String(index)}.md`,
				content: '# note\n\nbody\n',
				...(index < 30 ? { tags: ['#project/obsidian'], properties: { status: 'active' } } : {}),
			})),
		});

		const outcome = await overVault(app, { path_prefix: 'Projects/' });

		expect(outcome.considered).toBe(5000);
		expect(outcome.candidates).toHaveLength(30);
		expect(outcome.droppedByPath).toBe(4970);
		expect(app.reads.total).toBe(0);
	});
});

describe('path prefixes', () => {
	it('matches on segment boundaries, so a longer sibling folder is excluded', async () => {
		const app = createMockApp({
			files: [
				{ path: 'Projects/Alpha.md', content: 'a' },
				{ path: 'Projects/Alphabet/Note.md', content: 'b' },
				{ path: 'Projects/Obsidian/Release Plan.md', content: 'c' },
			],
		});

		// The classic bug `isWithinPrefix` exists to prevent: a string `startsWith` accepts
		// `Projects/Alphabet/Note.md` for the prefix `Projects/Alpha`. Segments do not — and
		// because a prefix names a *folder*, `Projects/Alpha` matches no file at all here
		// rather than half of them.
		const narrowed = await overVault(app, { path_prefix: 'Projects/Alpha' });
		expect(narrowed.candidates).toHaveLength(0);
		expect(narrowed.droppedByPath).toBe(3);

		const folder = await overVault(app, { path_prefix: 'Projects/' });
		expect(folder.candidates).toHaveLength(3);
	});

	it('normalises the prefix through the delegated normal form it was given', async () => {
		const app = createMockApp({ files: [{ path: 'projects/alpha.md', content: 'a' }] });
		const files = markdownListing(app);

		// An identity normaliser compares `PROJECTS/` against `projects/` and matches nothing:
		// a systematically wrong answer rather than a build failure, which is exactly why
		// `paths.ts` refuses to default one and why this module requires it.
		const identity = await overFiles(app, files, { path_prefix: 'PROJECTS/' }, (raw) => raw);
		expect(identity.candidates).toHaveLength(0);

		const lowerCased = await overFiles(app, files, { path_prefix: 'PROJECTS/' }, lowerCaseNormalise);
		expect(lowerCased.candidates.map((file) => file.path)).toEqual(['projects/alpha.md']);
	});

	it('returns every file for an empty prefix, which is the documented exactness case', async () => {
		const app = createMockApp({ files: [{ path: 'A.md', content: 'a' }, { path: 'B.md', content: 'b' }] });
		const outcome = await overVault(app, {});
		expect(outcome.candidates).toHaveLength(2);
		expect(hasFilters(NO_FILTERS)).toBe(false);
		expect(describeFilters(NO_FILTERS)).toBeNull();
	});
});

describe('tags', () => {
	const app = createMockApp({
		files: [
			{ path: 'Deep.md', content: 'a', tags: ['#project/obsidian/api'] },
			{ path: 'Shallow.md', content: 'b', tags: ['#project'] },
			{ path: 'Lookalike.md', content: 'c', tags: ['#projectile'] },
			{ path: 'Other.md', content: 'd', tags: ['#reference'] },
		],
	});

	it('matches a parent tag hierarchically, on a segment boundary', async () => {
		const outcome = await overVault(app, { tags: ['project'] });
		expect(outcome.candidates.map((file) => file.path)).toEqual(['Deep.md', 'Shallow.md']);
	});

	it('never matches a tag that merely starts with the same characters', () => {
		expect(tagSatisfies('#project', '#projectile')).toBe(false);
		expect(tagSatisfies('#project', '#project')).toBe(true);
		expect(tagSatisfies('#project', '#project/obsidian')).toBe(true);
		expect(tagSatisfies('', '#project')).toBe(false);
	});

	it('accepts either spelling, with or without the leading hash', () => {
		expect(normaliseTag('project/obsidian')).toBe('#project/obsidian');
		expect(normaliseTag('#project/obsidian')).toBe('#project/obsidian');
		expect(normaliseTag('  spaced  ')).toBe('#spaced');
		expect(normaliseTag('   ')).toBe('');
	});

	it('requires every requested tag', async () => {
		// A requested tag matches a cached tag *below* it, which is Obsidian's own direction:
		// `#project` finds `#project/obsidian`, and `#obsidian` does not find
		// `#project/obsidian`. Two requests therefore compose as an intersection.
		const both = await overVault(app, { tags: ['project', 'project/obsidian'] });
		expect(both.candidates.map((file) => file.path)).toEqual(['Deep.md']);

		const none = await overVault(app, { tags: ['project', 'missing'] });
		expect(none.candidates).toHaveLength(0);
		expect(none.droppedByTag).toBe(4);
	});
});

describe('properties', () => {
	const filter = (name: string, equals: unknown): PropertyFilter => ({ name, equals });

	it('compares strings, numbers, booleans, and lists through the ports narrowers', () => {
		const properties = { status: 'active', rank: 3, done: false, owners: ['gin', 'noa'] };

		expect(propertyMatches(properties, filter('status', 'active'))).toBe(true);
		expect(propertyMatches(properties, filter('status', 'done'))).toBe(false);
		expect(propertyMatches(properties, filter('rank', 3))).toBe(true);
		expect(propertyMatches(properties, filter('rank', '3'))).toBe(false);
		expect(propertyMatches(properties, filter('done', false))).toBe(true);
		expect(propertyMatches(properties, filter('done', 'false'))).toBe(false);
		expect(propertyMatches(properties, filter('owners', ['gin', 'noa']))).toBe(true);
		expect(propertyMatches(properties, filter('owners', ['gin']))).toBe(false);
		// A scalar asked of a list is membership, which is what a `status in [...]` filter means.
		expect(propertyMatches(properties, filter('owners', 'noa'))).toBe(true);
		expect(propertyMatches(properties, filter('owners', 'someone'))).toBe(false);
	});

	it('matches nothing for a property the note does not carry', () => {
		expect(propertyMatches({}, filter('status', 'active'))).toBe(false);
		expect(propertyMatches({ status: null }, filter('status', 'active'))).toBe(false);
	});

	it('matches nothing when either side is a shape it cannot compare', () => {
		const properties = { nested: { a: 1 }, numbers: [1, 2] };

		// An unrecognised *request* must not degenerate into "matches a note with no property".
		expect(propertyMatches({}, filter('nested', { a: 1 }))).toBe(false);
		// A list of numbers narrows to nothing rather than to an empty list, so `equals: []`
		// cannot match it.
		expect(propertyMatches(properties, filter('numbers', []))).toBe(false);
	});

	it('narrows every requested property, all of which must hold', async () => {
		const app = createMockApp({
			files: [
				{ path: 'Both.md', content: 'a', properties: { status: 'active', rank: 1 } },
				{ path: 'One.md', content: 'b', properties: { status: 'active', rank: 2 } },
				{ path: 'Neither.md', content: 'c', properties: { status: 'done', rank: 1 } },
			],
		});

		const outcome = await overVault(app, { properties: { status: 'active', rank: 1 } });
		expect(outcome.candidates.map((file) => file.path)).toEqual(['Both.md']);
	});
});

describe('modified_after', () => {
	it('keeps a note modified at the bound and drops an earlier one', async () => {
		const app = createMockApp({
			files: [
				{ path: 'Old.md', content: 'a', mtime: 1_000 },
				{ path: 'Boundary.md', content: 'b', mtime: 2_000 },
				{ path: 'New.md', content: 'c', mtime: 3_000 },
			],
		});

		const outcome = await overVault(app, { modified_after: 2_000 });
		expect(outcome.candidates.map((file) => file.path)).toEqual(['Boundary.md', 'New.md']);
		expect(outcome.droppedByMtime).toBe(1);
	});

	it('narrows nothing when the bound is not a finite number', () => {
		const filters = createFilters({ modified_after: Number.NaN }, nfcNormalise);
		expect(filters.modifiedAfter).toBeNull();
		expect(hasFilters(filters)).toBe(false);
	});
});

describe('the declared staleness', () => {
	it('misses a file whose properties changed after indexing, and reports the miss', async () => {
		// The exact case docs/internal/search.md names: Obsidian's index still says `status: draft` for a
		// note the user has since set to `active`. The pre-filter can only see the index, so the
		// note is missed — and the miss must be counted rather than hidden.
		const changed: MockFileFixture = {
			path: 'Changed.md',
			content: '---\nstatus: active\n---\n\nthe body\n',
			properties: { status: 'draft' },
		};
		const app = createMockApp({ files: [changed, { path: 'Other.md', content: 'b', properties: { status: 'active' } }] });

		const outcome = await overVault(app, { properties: { status: 'active' } });

		// Missed, because the cache is eventually consistent and this API does not pretend
		// otherwise. `filtersAreCacheBacked` is what makes the response say so.
		expect(outcome.candidates.map((file) => file.path)).toEqual(['Other.md']);
		expect(filtersAreCacheBacked(createFilters({ properties: { status: 'active' } }, NORMALISE))).toBe(
			true,
		);
	});

	it('excludes a candidate the cache holds no entry for, and counts it', async () => {
		const app = createMockApp({
			files: [
				{ path: 'Indexed.md', content: 'a', tags: ['#project'] },
				{ path: 'Unindexed.md', content: 'b', cached: false },
			],
		});

		const outcome = await overVault(app, { tags: ['project'] });

		expect(outcome.candidates.map((file) => file.path)).toEqual(['Indexed.md']);
		// Reported, so the caller can tell "no such note" from "no such note *in the index*".
		expect(outcome.unindexed).toBe(1);
		expect(app.reads.total).toBe(0);
	});

	it('is not stale when only a path prefix or a timestamp narrowed', () => {
		expect(filtersAreCacheBacked(createFilters({ path_prefix: 'Projects/' }, NORMALISE))).toBe(false);
		expect(filtersAreCacheBacked(createFilters({ modified_after: 1 }, NORMALISE))).toBe(false);
		expect(filtersAreCacheBacked(createFilters({ tags: ['project'] }, NORMALISE))).toBe(true);
	});
});

describe('describing the filter for meta.scan', () => {
	it('renders the one property case exactly as docs/internal/search.md shows it', () => {
		const described = describeFilters(
			createFilters({ properties: { status: 'active' } }, NORMALISE),
		);
		expect(described).toBe('properties.status=active');
	});

	it('joins several filters in a fixed order', () => {
		const described = describeFilters(
			createFilters(
				{
					path_prefix: 'Projects/',
					tags: ['project/obsidian'],
					properties: { status: 'active' },
					modified_after: Date.UTC(2026, 0, 1),
				},
				NORMALISE,
			),
		);
		expect(described).toBe(
			'path_prefix=Projects/, tags=#project/obsidian, properties.status=active, ' +
				'modified_after=2026-01-01T00:00:00.000Z',
		);
	});

	it('bounds one value so a giant property cannot dominate the metadata block', () => {
		const described = describeFilters(
			createFilters({ properties: { note: 'x'.repeat(500) } }, NORMALISE),
		);
		expect(described).not.toBeNull();
		expect((described ?? '').length).toBeLessThan(100);
		expect(described?.endsWith('…')).toBe(true);
	});

	it('names a shape rather than inventing a rendering of it', () => {
		expect(describeFilterValue({ a: 1 })).toBe('object');
		expect(describeFilterValue(['a', 'b'])).toBe('a,b');
		expect(describeFilterValue(7)).toBe('7');
		expect(describeFilterValue(true)).toBe('true');
		expect(describeFilterValue(null)).toBe('');
	});

	it('sorts property names, so two spellings of one question share a cache key', () => {
		const first = createFilters({ properties: { status: 'active', owner: 'gin' } }, NORMALISE);
		const second = createFilters({ properties: { owner: 'gin', status: 'active' } }, NORMALISE);
		expect(first.properties.map((property) => property.name)).toEqual(['owner', 'status']);
		expect(describeFilters(first)).toBe(describeFilters(second));
	});
});

describe('determinism', () => {
	it('returns candidates in ascending path order whatever order the listing had', async () => {
		const app = createMockApp({
			files: [
				{ path: 'Zebra.md', content: 'z' },
				{ path: 'alpha.md', content: 'a' },
				{ path: 'Middle.md', content: 'm' },
			],
		});

		const outcome = await overVault(app, {});

		// Code-unit order, not a locale's: `Middle` < `Zebra` < `alpha`, which is the only
		// ordering every JavaScript implementation agrees on. A locale comparison would make
		// the candidate set depend on the machine, and once `MAX_FILES_PER_REQUEST` cuts it, a
		// different set is a different answer.
		expect(outcome.candidates.map((file) => file.path)).toEqual([
			'Middle.md',
			'Zebra.md',
			'alpha.md',
		]);
	});
});

/**
 * The pre-filter observes the budget it was admitted under.
 *
 * `docs/internal/audit-repository.md` R-002: this loop walked the whole listing awaiting a
 * `getStructure` per candidate, with no charge, no yield and no deadline check, so a
 * caller's `request_deadline_ms` was never observed here — and a `path_prefix`-free
 * tag filter on a large vault could hold the editor's event loop for the whole pass.
 */
describe('the pre-filter stops when the admitted budget says stop', () => {
	const MANY = Array.from({ length: 40 }, (_, index) => ({
		path: `Notes/Note ${String(index).padStart(3, '0')}.md`,
		content: `# Note ${String(index)}`,
		tags: ['#project'],
	}));

	function over(app: MockApp, filters: Parameters<typeof createFilters>[0], reads: Parameters<typeof preFilter>[0]['reads']) {
		return preFilter({
			files: markdownListing(app),
			structure: portsOver(app).structure,
			filters: createFilters(filters, NORMALISE),
			normalise: NORMALISE,
			reads,
			yieldToEventLoop: async () => undefined,
		});
	}

	const stopping = (reason: 'deadline' | 'rate_limit') => ({
		charge: () => false,
		stopReason: () => reason,
		rateLimitOmission: () => ({ reason: 'rate_limit' as const, retry_after_ms: 250 }),
	});

	it('considers nothing once the budget has already stopped', async () => {
		const app = createMockApp({ files: MANY });
		const outcome = await over(app, { tags: ['project'] }, stopping('deadline'));

		expect(outcome.candidates).toHaveLength(0);
		expect(outcome.considered).toBe(MANY.length);
	});

	it('names the first candidate it did not consider', async () => {
		// Without this the scan goes on to answer from a subset and nothing says so — the
		// partial answer wearing a complete shape, which is priority 2 failing.
		const app = createMockApp({ files: MANY });
		const outcome = await over(app, { tags: ['project'] }, stopping('rate_limit'));

		expect(outcome.stoppedAt).toBe('Notes/Note 000.md');
	});

	it('stops the loop early rather than walking every file', async () => {
		const app = createMockApp({ files: MANY });
		let calls = 0;
		const structure = {
			...portsOver(app).structure,
			getStructure: async (path: string) => {
				calls += 1;
				if (calls > 3) {
					throw new Error('the pre-filter kept going after the budget stopped it');
				}
				return portsOver(app).structure.getStructure(path);
			},
		};

		const outcome = await preFilter({
			files: markdownListing(app),
			structure,
			filters: createFilters({ tags: ['project'] }, NORMALISE),
			normalise: NORMALISE,
			reads: { charge: () => false, stopReason: () => 'deadline', rateLimitOmission: stopping('deadline').rateLimitOmission },
			yieldToEventLoop: async () => undefined,
		});

		expect(outcome.stoppedAt).not.toBeNull();
	});

	it('reports no stop when the budget never stops', async () => {
		const app = createMockApp({ files: MANY });
		const outcome = await overVault(app, { tags: ['project'] });

		expect(outcome.stoppedAt).toBeNull();
		expect(outcome.candidates).toHaveLength(MANY.length);
	});
});

describe('an accent stored as a separate character', () => {
	it('does not hide a tag or a property value', () => {
		expect(tagSatisfies(normaliseTag('caf\u00e9'), '#cafe\u0301/menu')).toBe(true);
		expect(tagSatisfies(normaliseTag('cafe\u0301'), '#caf\u00e9')).toBe(true);
		expect(propertyMatches({ place: 'Cafe\u0301' }, { name: 'place', equals: 'Caf\u00e9' })).toBe(true);
		expect(propertyMatches({ place: ['Caf\u00e9'] }, { name: 'place', equals: 'Cafe\u0301' })).toBe(true);
	});

	it('does not hide a property by its name, and prefers the one spelled as asked', () => {
		const [one, two] = ['Caf\u00e9', 'Cafe\u0301'];
		expect(propertyMatches({ [two]: 'x' }, { name: one, equals: 'x' })).toBe(true);
		expect(propertyMatches({ [one]: 'x' }, { name: two, equals: 'x' })).toBe(true);
		expect(propertyMatches({ [two]: 'x', [one]: 'y' }, { name: one, equals: 'x' })).toBe(false);
		expect(propertyMatches({ Cafe: 'x' }, { name: one, equals: 'x' })).toBe(false);
	});

	it('still tells an accented tag from a plain one', () => {
		expect(tagSatisfies(normaliseTag('cafe'), '#caf\u00e9')).toBe(false);
	});
});
