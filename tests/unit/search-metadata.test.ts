/**
 * Metadata search: property and tag matching with **zero file reads**.
 *
 * docs/internal/search.md's promise for this endpoint is precise — "served entirely from the metadata
 * cache, so it costs no file reads and is cheap under a swarm" — and it is the promise this
 * file measures rather than repeats. Every test asserts against the mock's read ledger, and
 * the first one asserts the ledger is *untouched*, which is the only way "no file reads" can
 * be wrong in a way a test would notice.
 *
 * The second claim is the endpoint's availability under throttling: a metadata search charges
 * nothing, so an exhausted file-read bucket must not stop it. That is tested with a real
 * limiter whose bucket is empty, because a stub would only prove the service calls whatever it
 * was handed.
 */

import { describe, expect, it } from 'vitest';

import {
	InFlightLimiter,
	RateLimiter,
	RequestGuard,
	type AdmissionHandle,
} from '../../src/core/ratelimit.js';
import { LruResultCache } from '../../src/core/search/cache.js';
import {
	describeConditions,
	metadataSearchCacheKey,
	normaliseConditions,
	searchMetadata,
	type MetadataSearchItem,
	type MetadataSearchRequest,
	type MetadataSearchServices,
} from '../../src/core/search/metadata.js';
import type { ScannedResult } from '../../src/core/search/scan.js';
import { createMockApp, type MockApp, type MockFileFixture } from '../mocks/obsidian.js';
import {
	countingYield,
	manualClock,
	portsOver,
	structureReaderOver,
	NORMALISE,
	withOverrides,
	type Overrides,
} from '../support/search-harness.js';

/* ------------------------------------------------------------------------- *
 * Harness
 * ------------------------------------------------------------------------- */

function harness(mock: MockApp, reads: MetadataSearchServices['reads'], clock = manualClock()) {
	const cache = new LruResultCache<ScannedResult<MetadataSearchItem>>({ capacity: 8 });
	const yields = countingYield();
	const services: MetadataSearchServices = {
		vault: portsOver(mock),
		reads,
		cache,
		normalise: NORMALISE,
		now: clock.now,
		yieldToEventLoop: yields.yield,
	};
	return { services, cache, clock, yields };
}

/** The budgets every request in this file starts from. */
const BUDGETS = { max_response_bytes: 50_000, max_results: 50, vault_revision: 1 };

/** The request docs/internal/search.md's example shows: one property condition. */
function request(over: Overrides<MetadataSearchRequest> = {}): MetadataSearchRequest {
	return withOverrides({ property: { name: 'status', equals: 'active' }, ...BUDGETS }, over);
}

/** A request with tags and no property: a tag query. */
function tagRequest(
	tags: readonly string[],
	over: Overrides<MetadataSearchRequest> = {},
): MetadataSearchRequest {
	return withOverrides({ tags, ...BUDGETS }, over);
}

/** A request with no conditions at all: a listing. */
function listing(over: Overrides<MetadataSearchRequest> = {}): MetadataSearchRequest {
	return withOverrides({ ...BUDGETS }, over);
}

/** The cursor an assembly issued, or a loud failure rather than an `undefined` argument. */
function cursorOf(assembly: { readonly next_cursor?: string }): string {
	if (assembly.next_cursor === undefined) {
		throw new Error('expected a next_cursor, but the page was the last one');
	}
	return assembly.next_cursor;
}

/** A read budget that always permits work, for the tests that are not about throttling. */
function alwaysPermit(): MetadataSearchServices['reads'] {
	return {
		charge: () => true,
		stopReason: () => null,
		rateLimitOmission: () => ({ reason: 'rate_limit' as const, retry_after_ms: 1 }),
	};
}

function vaultOf(files: MockFileFixture[]): MockApp {
	return createMockApp({ files });
}

/** The four notes the matching tests share. */
function mixedVault(): MockApp {
	return vaultOf([
		{
			path: 'Projects/Alpha.md',
			content: '# Alpha\n',
			tags: ['#project/obsidian', '#api'],
			properties: { status: 'active', rank: 1 },
		},
		{
			path: 'Projects/Beta.md',
			content: '# Beta\n',
			tags: ['#project/obsidian'],
			properties: { status: 'done', rank: 2 },
		},
		{
			path: 'Archive/Gamma.md',
			content: '# Gamma\n',
			tags: ['#reference'],
			properties: { status: 'active' },
		},
		{ path: 'Archive/Unindexed.md', content: '# Unindexed\n', cached: false },
	]);
}

/* ------------------------------------------------------------------------- *
 * Zero reads
 * ------------------------------------------------------------------------- */

describe('metadata search costs no file reads', () => {
	it('touches the index and nothing else', async () => {
		const mock = mixedVault();
		const { services } = harness(mock, alwaysPermit());

		const assembly = await searchMetadata(request(), services);

		expect(assembly.results.map((item) => item.path)).toEqual([
			'Archive/Gamma.md',
			'Projects/Alpha.md',
		]);
		expect(assembly.scan.files_read).toBe(0);
		// The claim itself: a metadata query that read a byte would be a bulk read wearing a
		// different hat, which is what this endpoint exists to avoid.
		expect(mock.reads.total).toBe(0);
		expect(mock.reads.calls).toEqual([]);
	});

	it('reports files_read even though it is always zero, so the field means one thing', async () => {
		const { services } = harness(mixedVault(), alwaysPermit());
		const assembly = await searchMetadata(request(), services);

		expect(assembly.scan.files_read).toBe(0);
		expect(assembly.scan.files_considered).toBe(4);
		expect(assembly.scan.result_cache).toBe('miss');
		expect(assembly.scan.elapsed_ms).toBeGreaterThanOrEqual(0);
	});
});

/* ------------------------------------------------------------------------- *
 * Identities, not bodies
 * ------------------------------------------------------------------------- */

describe('what a result carries', () => {
	it('returns an identity, the note’s tags, and no body', async () => {
		const { services } = harness(mixedVault(), alwaysPermit());
		const assembly = await searchMetadata(
			request({ property: { name: 'status', equals: 'active' }, tags: ['project'] }),
			services,
		);

		const [alpha] = assembly.results;
		expect(alpha?.path).toBe('Projects/Alpha.md');
		expect(alpha?.title).toBe('Alpha');
		expect(alpha?.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
		// The whole cached tag list, so a hierarchical match is checkable rather than trusted.
		expect(alpha?.tags).toEqual(['#project/obsidian', '#api']);
		expect(Object.keys(alpha ?? {}).sort()).toEqual([
			'path',
			'properties',
			'tags',
			'title',
			'updated_at',
		]);
	});

	it('publishes only the requested property', async () => {
		const { services } = harness(mixedVault(), alwaysPermit());
		const assembly = await searchMetadata(request(), services);

		const [alpha] = assembly.results.filter((item) => item.path === 'Projects/Alpha.md');
		expect(alpha?.properties).toEqual({ status: 'active' });
		// `Projects/Alpha.md` carries a `rank` the request never asked about, and it is not
		// published: an identity is not a copy of the note.
		expect(Object.keys(alpha?.properties ?? {})).toEqual(['status']);
	});

	it('omits properties entirely when the request asked for none', async () => {
		const { services } = harness(mixedVault(), alwaysPermit());
		const assembly = await searchMetadata(
			tagRequest(['reference']),
			services,
		);

		expect(assembly.results).toHaveLength(1);
		expect(Object.hasOwn(assembly.results[0] ?? {}, 'properties')).toBe(false);
	});

	it('compares a list property by order-sensitive equality, or by membership', async () => {
		const mock = vaultOf([
			{ path: 'A.md', content: 'a', properties: { owners: ['gin', 'noa'] } },
			{ path: 'B.md', content: 'b', properties: { owners: ['noa', 'gin'] } },
		]);
		const { services } = harness(mock, alwaysPermit());

		const ordered = await searchMetadata(
			request({ property: { name: 'owners', equals: ['gin', 'noa'] } }),
			services,
		);
		expect(ordered.results.map((item) => item.path)).toEqual(['A.md']);

		const member = await searchMetadata(
			request({ property: { name: 'owners', equals: 'noa' } }),
			services,
		);
		expect(member.results).toHaveLength(2);
	});
});

/* ------------------------------------------------------------------------- *
 * Conditions
 * ------------------------------------------------------------------------- */

describe('conditions', () => {
	it('requires every tag, each on a segment boundary', async () => {
		const { services } = harness(mixedVault(), alwaysPermit());

		const hierarchical = await searchMetadata(tagRequest(['project']), services);
		expect(hierarchical.results.map((item) => item.path)).toEqual([
			'Projects/Alpha.md',
			'Projects/Beta.md',
		]);

		const both = await searchMetadata(tagRequest(['project', 'api']), services);
		expect(both.results.map((item) => item.path)).toEqual(['Projects/Alpha.md']);
	});

	it('requires the property and every tag together', async () => {
		const { services } = harness(mixedVault(), alwaysPermit());
		const assembly = await searchMetadata(request({ tags: ['project'] }), services);

		// `Projects/Alpha.md` is `active` and `Projects/Beta.md` is not, so the tag filter and
		// the property filter intersect.
		expect(assembly.results.map((item) => item.path)).toEqual(['Projects/Alpha.md']);
	});

	it('lists the whole vault when nothing narrowed it', async () => {
		const { services } = harness(mixedVault(), alwaysPermit());
		const assembly = await searchMetadata(listing(), services);

		// REPORTED as an interpretation: docs/internal/search.md's example declares both conditions, and
		// says nothing about neither. A listing reads nothing, so it costs nothing either.
		expect(assembly.results.map((item) => item.path)).toEqual([
			'Archive/Gamma.md',
			// The unindexed note is included by a listing: it is a real file with no known tags.
			'Archive/Unindexed.md',
			'Projects/Alpha.md',
			'Projects/Beta.md',
		]);
		expect(assembly.scan.unindexed).toBe(1);
		expect(assembly.results.find((item) => item.path === 'Archive/Unindexed.md')?.tags).toEqual([]);
	});

	it('refuses a property condition with no name', async () => {
		const { services } = harness(mixedVault(), alwaysPermit());

		await expect(
			searchMetadata(request({ property: { name: '  ', equals: 'active' } }), services),
		).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
	});

	it('refuses max_response_bytes above the published ceiling', async () => {
		const { services } = harness(mixedVault(), alwaysPermit());
		await expect(searchMetadata(request({ max_response_bytes: 50_001 }), services)).rejects.toMatchObject({
			code: 'RESULT_LIMIT_EXCEEDED',
		});
	});

	it('describes itself for meta.scan in the same vocabulary as text search', () => {
		expect(describeConditions(normaliseConditions(request(), NORMALISE))).toBe('properties.status=active');
		expect(
			describeConditions(normaliseConditions(tagRequest(['project']), NORMALISE)),
		).toBe('tags=#project');
		expect(
			describeConditions(normaliseConditions(listing(), NORMALISE)),
		).toBeNull();
	});
});

/* ------------------------------------------------------------------------- *
 * The file name
 * ------------------------------------------------------------------------- */

describe('part of the file name', () => {
	const vault = (): MockApp =>
		vaultOf([
			{ path: 'Trips/Cafe\u0301 List.md', content: 'a', tags: ['#food'] },
			{ path: 'Work/CAFE rules.md', content: 'b', tags: ['#food'] },
			{ path: 'Work/Fresh cafe.md', content: 'c', cached: false },
			{ path: 'Cafe/Other.md', content: 'cafe' },
		]);
	const ALL = ['Trips/Cafe\u0301 List.md', 'Work/CAFE rules.md', 'Work/Fresh cafe.md'];
	const found = (assembly: { readonly results: readonly MetadataSearchItem[] }) => assembly.results.map(({ path }) => path);

	it.each(['cafe', 'CAFE', 'caf\u00e9', 'cafe\u0301', ' cafe '])(
		'is found whatever its letter case and accents, without a read, and in a note not indexed yet: %j',
		async (name) => {
			const mock = vault();
			const assembly = await searchMetadata(listing({ name }), harness(mock, alwaysPermit()).services);
			expect(found(assembly)).toEqual(ALL);
			expect(assembly.scan).toMatchObject({ files_matched: 3, pre_filter: 'name=cafe' });
			expect(mock.reads.total).toBe(0);
		},
	);

	it('is found with .md, and never in the folder', async () => {
		const { services } = harness(vault(), alwaysPermit());
		expect(found(await searchMetadata(listing({ name: 'Fresh cafe.md' }), services))).toEqual(['Work/Fresh cafe.md']);
		expect(found(await searchMetadata(listing({ name: 'work' }), services))).toEqual([]);
	});

	it('narrows together with a folder and a tag', async () => {
		const { services } = harness(vault(), alwaysPermit());
		expect(found(await searchMetadata(listing({ name: 'cafe', path_prefix: 'Work' }), services))).toEqual(ALL.slice(1));
		expect(found(await searchMetadata(listing({ name: 'cafe', path_prefix: 'Work', tags: ['food'] }), services))).toEqual(['Work/CAFE rules.md']);
	});

	it('is part of the question: for the stored answers, and for the cursor', async () => {
		const { services } = harness(vault(), alwaysPermit());
		const first = await searchMetadata(listing({ name: 'cafe', max_results: 2 }), services);
		expect(found(first)).toEqual(ALL.slice(0, 2));
		expect(found(await searchMetadata(listing({ name: 'other', max_results: 2 }), services))).toEqual(['Cafe/Other.md']);

		const cursor = cursorOf(first);
		expect(found(await searchMetadata(listing({ name: 'cafe', max_results: 2, cursor }), services))).toEqual(ALL.slice(2));
		for (const name of ['other', undefined]) {
			await expect(searchMetadata(listing({ name, max_results: 2, cursor }), services)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
		}
	});

	it.each(['', '  ', '.md'])('is refused when nothing is left of it: %j', async (name) => {
		await expect(searchMetadata(listing({ name }), harness(vault(), alwaysPermit()).services)).rejects.toMatchObject({
			code: 'INVALID_ARGUMENT',
			details: { parameter: 'name' },
		});
	});
});

/* ------------------------------------------------------------------------- *
 * The declared staleness
 * ------------------------------------------------------------------------- */

describe('the declared staleness', () => {
	it('does not send what is true of every answer', async () => {
		const { services } = harness(mixedVault(), alwaysPermit());
		const assembly = await searchMetadata(request(), services);

		expect(assembly.scan).not.toHaveProperty('pre_filter_stale');
	});

	it('excludes an unindexed candidate when a condition ran, and counts it', async () => {
		const mock = mixedVault();
		const { services } = harness(mock, alwaysPermit());

		const assembly = await searchMetadata(request(), services);

		// `Archive/Unindexed.md` has no cached properties, so the condition cannot judge it.
		expect(assembly.results.map((item) => item.path)).not.toContain('Archive/Unindexed.md');
		expect(assembly.scan.unindexed).toBe(1);
		expect(assembly.warnings.join(' ')).toContain('no metadata-cache entry');
		expect(mock.reads.total).toBe(0);
	});
});

/* ------------------------------------------------------------------------- *
 * Throttling
 * ------------------------------------------------------------------------- */

describe('availability under throttling', () => {
	it('answers with an empty file-read bucket, because it charges nothing', async () => {
		const limiter = new RateLimiter({
			perCredential: { burst: 0, refillPerSecond: 0 },
			global: { burst: 0, refillPerSecond: 0 },
		});
		const handle = await new RequestGuard({
			limiter,
			inFlight: new InFlightLimiter({ globalCap: 3, perCredentialCap: 1, maxWaitMs: 2_000 }),
		}).admit({
			credentialId: 'cred_test',
			// A listing costs no reads, so admission charges none either — which the empty
			// bucket would refuse if it were charged.
			expectedCost: 0,
			now: () => 1_000,
			yieldToEventLoop: async () => undefined,
		});
		expect(handle.stopReason()).toBe('rate_limit');

		const { services } = harness(mixedVault(), handle);
		const assembly = await searchMetadata(request(), services);

		// The one endpoint a throttled agent can still use must stay reachable, or the advice
		// "narrow your filters" has nowhere to lead.
		expect(assembly.results).toHaveLength(2);
		expect(assembly.omitted).toEqual([]);
		handle.release();
	});

	it('stops at the deadline with a partial answer, not an error', async () => {
		const clock = manualClock(1_000);
		const mock = mixedVault();
		const ports = portsOver(mock);
		// The clock advances a second per index lookup, so the deadline lands mid-walk with no
		// timer anywhere.
		const advancing = {
			...ports,
			structure: {
				...structureReaderOver(mock.metadataCache),
				getStructure: async (path: string) => {
					const structure = await ports.structure.getStructure(path);
					clock.advance(1_000);
					return structure;
				},
			},
		};
		const handle = await new RequestGuard({
			limiter: new RateLimiter({
				perCredential: { burst: 100, refillPerSecond: 0 },
				global: { burst: 100, refillPerSecond: 0 },
			}),
			inFlight: new InFlightLimiter({ globalCap: 3, perCredentialCap: 1, maxWaitMs: 2_000 }),
		}).admit({
			credentialId: 'cred_test',
			expectedCost: 1,
			deadlineAtMs: 2_500,
			now: clock.now,
			yieldToEventLoop: async () => undefined,
		});

		const { services } = harness(mock, handle, clock);
		const assembly = await searchMetadata(request(), { ...services, vault: advancing });

		expect(assembly.scan.files_read).toBe(0);
		// Two candidates judged before the clock passed the deadline; the third is named as the
		// first one this request did not look at.
		expect(assembly.results.map((item) => item.path)).toEqual(['Archive/Gamma.md']);
		expect(assembly.omitted).toEqual([{ path: 'Projects/Alpha.md', reason: 'deadline' }]);
		expect(assembly.warnings.join(' ')).toContain('request deadline');
		handle.release();
	});

	it('never caches a walk the deadline cut short', async () => {
		const clock = manualClock(1_000);
		const limiter = new RateLimiter({
			perCredential: { burst: 100, refillPerSecond: 0 },
			global: { burst: 100, refillPerSecond: 0 },
		});
		const handle: AdmissionHandle = await new RequestGuard({
			limiter,
			inFlight: new InFlightLimiter({ globalCap: 3, perCredentialCap: 1, maxWaitMs: 2_000 }),
		}).admit({
			credentialId: 'cred_test',
			expectedCost: 1,
			deadlineAtMs: 1_000,
			now: clock.now,
			yieldToEventLoop: async () => undefined,
		});

		const { services, cache } = harness(mixedVault(), handle, clock);
		await searchMetadata(request(), services);

		expect(cache.stats.entries).toBe(0);
		handle.release();
	});
});

/* ------------------------------------------------------------------------- *
 * Paging and caching
 * ------------------------------------------------------------------------- */

describe('paging', () => {
	it('pages in path order with a cursor and never repeats a note', async () => {
		const { services } = harness(mixedVault(), alwaysPermit());

		const first = await searchMetadata(tagRequest(['project'], { max_results: 1 }), services);
		expect(first.results.map((item) => item.path)).toEqual(['Projects/Alpha.md']);
		expect(cursorOf(first)).toBeDefined();
		expect(first.omitted).toEqual([]);

		const second = await searchMetadata(
			tagRequest(['project'], { max_results: 1, cursor: cursorOf(first) }),
			services,
		);
		expect(second.results.map((item) => item.path)).toEqual(['Projects/Beta.md']);
		expect(second.next_cursor).toBeUndefined();
	});

	it('follows a cursor from another vault revision, with a warning', async () => {
		const { services } = harness(mixedVault(), alwaysPermit());
		const first = await searchMetadata(request({ max_results: 1 }), services);

		const second = await searchMetadata(request({ max_results: 1, cursor: cursorOf(first), vault_revision: 9 }), services);
		expect(second.results).toHaveLength(1);
		expect(second.results).not.toEqual(first.results);
		expect(second.warnings.at(-1)).toContain('The vault changed since');
	});
});

describe('the shared cache', () => {
	it('serves an identical question without walking the index again', async () => {
		const mock = mixedVault();
		const { services, cache } = harness(mock, alwaysPermit());

		const first = await searchMetadata(request(), services);
		const second = await searchMetadata(request(), services);

		expect(first.scan.result_cache).toBe('miss');
		expect(second.scan.result_cache).toBe('hit');
		expect(second.scan.files_read).toBe(0);
		expect(second.results).toEqual(first.results);
		expect(cache.stats.hits).toBe(1);
	});

	it('misses again once the vault revision moves', async () => {
		const { services, cache } = harness(mixedVault(), alwaysPermit());
		await searchMetadata(request(), services);
		await searchMetadata(request({ vault_revision: 2 }), services);

		expect(cache.stats.invalidations).toBeGreaterThan(0);
		expect(cache.stats.entries).toBe(1);
	});

	it('does not confuse two different conditions', async () => {
		const { services } = harness(mixedVault(), alwaysPermit());
		await searchMetadata(request(), services);
		const other = await searchMetadata(request({ property: { name: 'status', equals: 'done' } }), services);

		expect(other.scan.result_cache).toBe('miss');
		expect(other.results.map((item) => item.path)).toEqual(['Projects/Beta.md']);
	});

	it('builds one key for one question', () => {
		const conditions = normaliseConditions(request(), NORMALISE);
		expect(metadataSearchCacheKey(request(), conditions, 2)).toBe(
			metadataSearchCacheKey(tagRequest(['project']), conditions, 2),
		);
		expect(metadataSearchCacheKey(request(), conditions, 2)).not.toBe(
			metadataSearchCacheKey(request(), conditions, 3),
		);
	});
});

describe('cooperative yielding', () => {
	it('hands the event loop back once per batch', async () => {
		const files = Array.from({ length: 20 }, (_unused, index) => ({
			path: `Note ${String(index).padStart(3, '0')}.md`,
			content: '# note\n',
			tags: ['#bulk'],
		}));
		const { services, yields } = harness(vaultOf(files), alwaysPermit());

		await searchMetadata(tagRequest(['bulk']), services);

		// Twenty candidates in batches of eight: two boundary hand-backs.
		expect(yields.calls).toBe(2);
	});
});

describe('a folder', () => {
	it('narrows a listing and a condition, on a segment boundary', async () => {
		const { services } = harness(mixedVault(), alwaysPermit());
		const all = await searchMetadata(listing({ path_prefix: 'Projects/' }), services);
		expect(all.results.map(({ path }) => path)).toEqual(['Projects/Alpha.md', 'Projects/Beta.md']);
		expect(all.scan).toMatchObject({ files_considered: 2, files_matched: 2, pre_filter: 'path_prefix=Projects/' });
		expect((await searchMetadata(listing({ path_prefix: 'Proj' }), services)).results).toEqual([]);
		const active = await searchMetadata(request({ path_prefix: 'Projects' }), services);
		expect(active.results.map(({ path }) => path)).toEqual(['Projects/Alpha.md']);
	});

	it('is part of the question a cursor belongs to', async () => {
		const { services } = harness(mixedVault(), alwaysPermit());
		const page = await searchMetadata(listing({ max_results: 1 }), services);
		await expect(
			searchMetadata(listing({ max_results: 1, cursor: cursorOf(page), path_prefix: 'Projects' }), services),
		).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
	});
});

it('counts every match, not only the page', async () => {
	const { services } = harness(mixedVault(), alwaysPermit());
	const page = await searchMetadata(listing({ max_results: 1 }), services);
	expect(page.results).toHaveLength(1);
	expect(page.scan.files_matched).toBe(4);
});
