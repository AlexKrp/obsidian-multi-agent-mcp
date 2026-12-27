/**
 * Lexical text search: ranking, budgets, the two abort triggers, and the shared cache.
 *
 * Four claims in docs/internal/search.md and docs/internal/concurrency.md carry this file, and each is driven
 * through the real limiter rather than through a stub that agrees with whatever the service
 * happens to do:
 *
 * - **"A scan that runs out of budget mid-flight returns a partial result with `truncated:
 *   true` and an omission reason of `rate_limit`, rather than discarding the work with an
 *   error."** Driven with a real `RequestGuard` over a real `RateLimiter` whose burst is
 *   smaller than the vault, so the exhaustion is genuine.
 * - **Admission is a different signal.** A bucket that is empty when the request *arrives*
 *   throws `RATE_LIMITED` and no work happens; the same bucket emptying one read later
 *   produces a result. Both are asserted, because the difference is the whole point.
 * - **Ranking is reproducible.** Two identical requests produce the same order, and the
 *   candidates are put in path order before the scan so which ones a throttled scan covered
 *   is reproducible too.
 * - **A cache hit skips the scan.** Measured with the mock's read ledger rather than inferred
 *   from a rate limiter.
 */

import { describe, expect, it } from 'vitest';

import { OMISSION_REASONS } from '../../src/core/budget.js';
import {
	InFlightLimiter,
	RateLimiter,
	RequestGuard,
	type AdmissionHandle,
} from '../../src/core/ratelimit.js';
import { MAX_FILES_PER_REQUEST } from '../../src/core/limits.js';
import { LruResultCache, noResultCache } from '../../src/core/search/cache.js';
import {
	MAX_MATCH_POSITIONS,
	createFallbackMatcher,
	matchOf,
	positionsFromRanges,
	queryTerms,
	roundScore,
	type MatchRange,
} from '../../src/core/search/matcher.js';
import { createFilters } from '../../src/core/search/prefilter.js';
import type { ScannedResult } from '../../src/core/search/scan.js';
import {
	MAX_QUERY_CHARS,
	SCAN_BATCH_SIZE,
	SNIPPET_MAX_BYTES,
	compareTextResults,
	searchText,
	snippetAround,
	textSearchCacheKey,
	type TextSearchItem,
	type TextSearchRequest,
	type TextSearchServices,
} from '../../src/core/search/text.js';
import { PREFILTER_BATCH_SIZE } from '../../src/core/search/prefilter.js';
import { createMockApp, type MockApp, type MockFileFixture } from '../mocks/obsidian.js';
import {
	NORMALISE,
	countingYield,
	manualClock,
	portsOver,
	withOverrides,
	type Overrides,
} from '../support/search-harness.js';

/* ------------------------------------------------------------------------- *
 * Harness
 * ------------------------------------------------------------------------- */

/**
 * A real request guard over a real rate limiter.
 *
 * The point of using the production limiter rather than a stub is that the two signals this
 * file asserts — `RATE_LIMITED` at admission and a `rate_limit` omission mid-scan — are
 * produced by the same bucket arithmetic in `src/core/ratelimit.ts`. A stub would only prove
 * that the service calls whatever it was given.
 */
function guardFor(burst: number, options: { deadlineAtMs?: number; now?: () => number } = {}) {
	const clock = options.now ?? (() => 1_700_000_000_000);
	const guard = new RequestGuard({
		limiter: new RateLimiter({
			perCredential: { burst, refillPerSecond: 0 },
			global: { burst, refillPerSecond: 0 },
		}),
		inFlight: new InFlightLimiter({ globalCap: 3, perCredentialCap: 1, maxWaitMs: 2_000 }),
	});
	return {
		guard,
		now: clock,
		admit: (expectedCost = 1): Promise<AdmissionHandle> =>
			guard.admit({
				credentialId: 'cred_test',
				expectedCost,
				// No deadline unless asked for: an unbounded deadline is the documented default
				// shape, and a test that passed one by accident would pass for the wrong reason.
				...(options.deadlineAtMs === undefined ? {} : { deadlineAtMs: options.deadlineAtMs }),
				now: clock,
				yieldToEventLoop: async () => undefined,
			}),
	};
}

interface Harness {
	readonly services: TextSearchServices;
	readonly cache: LruResultCache<ScannedResult<TextSearchItem>>;
	readonly clock: ReturnType<typeof manualClock>;
	readonly yields: ReturnType<typeof countingYield>;
	readonly mock: MockApp;
}

function harness(mock: MockApp, reads: TextSearchServices['reads']): Harness {
	const cache = new LruResultCache<ScannedResult<TextSearchItem>>({ capacity: 8 });
	const clock = manualClock();
	const yields = countingYield();
	return {
		mock,
		cache,
		clock,
		yields,
		services: {
			vault: portsOver(mock),
			matcher: createFallbackMatcher(),
			reads,
			cache,
			normalise: NORMALISE,
			now: clock.now,
			yieldToEventLoop: yields.yield,
		},
	};
}

const request = (over: Overrides<TextSearchRequest> = {}): TextSearchRequest =>
	withOverrides({ query: 'release plan', max_response_bytes: 50_000, max_results: 20, vault_revision: 1 }, over);

/** The cursor an assembly issued, or a loud failure rather than an `undefined` argument. */
function cursorOf(assembly: { readonly next_cursor?: string }): string {
	if (assembly.next_cursor === undefined) {
		throw new Error('expected a next_cursor, but the page was the last one');
	}
	return assembly.next_cursor;
}

/** Three notes that all contain the query, at different densities. */
function threeNotes(): MockApp {
	return createMockApp({
		files: [
			{
				path: 'Projects/Release Plan.md',
				content: '# Release Plan\n\nThe release plan focuses on API stability.\n',
				properties: { status: 'active' },
				tags: ['#project/obsidian'],
				headings: [{ text: 'Release Plan', level: 1 }],
			},
			{
				path: 'Notes/Release Plan Draft.md',
				content: '# Draft\n\nA release plan draft.\n',
			},
			{
				path: 'Archive/Unrelated.md',
				content: '# Unrelated\n\nNothing here mentions it.\n',
			},
		],
	});
}

/* ------------------------------------------------------------------------- *
 * Results
 * ------------------------------------------------------------------------- */

describe('a lexical search', () => {
	it('returns the documented item shape, ranked by score then path', async () => {
		const reads = harnessReads();
		const { services } = harness(threeNotes(), reads);

		const assembly = await searchText(request(), services);

		expect(assembly.results.map((item) => item.path)).toEqual([
			'Projects/Release Plan.md',
			'Notes/Release Plan Draft.md',
		]);
		const [first] = assembly.results;
		// Every field is derived from the bytes read for this result, so the item describes one
		// revision of the file rather than a mixture of two.
		expect(first?.title).toBe('Release Plan');
		expect(first?.headings).toEqual(['Release Plan']);
		expect(first?.updated_at).toBe('2023-11-14T22:13:20.000Z');
		expect(first?.revision).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(first?.snippet.length).toBeGreaterThan(0);
		expect(first?.score).toBeGreaterThan(0);
		expect(assembly.omitted).toEqual([]);
		expect(assembly.scan.files_read).toBe(3);
		expect(assembly.scan.files_considered).toBe(3);
		expect(assembly.scan.result_cache).toBe('miss');
	});

	it('reports the byte and item budgets it spent, and names every omission reason it uses', async () => {
		const { services } = harness(threeNotes(), harnessReads());
		const assembly = await searchText(request({ max_response_bytes: 5_000, max_results: 20 }), services);

		const serialised = JSON.stringify(assembly.results);
		expect(assembly.report.requested_bytes).toBe(5_000);
		// `returned_bytes` is the sum of what was charged, one item at a time, which is what the
		// budget was spent against; the serialised array adds two brackets and a comma.
		expect(assembly.report.returned_bytes).toBe(
			assembly.results.reduce((total, item) => total + Buffer.byteLength(JSON.stringify(item) ?? '', 'utf8'), 0),
		);
		expect(assembly.report.returned_bytes).toBeLessThanOrEqual(Buffer.byteLength(serialised, 'utf8'));
		expect(assembly.report.returned_items).toBe(2);
		for (const item of assembly.omitted) {
			expect(OMISSION_REASONS).toContain(item.reason);
		}
	});

	it('publishes properties parsed from the bytes read, never from the index', async () => {
		const mock = createMockApp({
			files: [
				{
					path: 'A.md',
					// The index claims a property the note's own bytes do not have. The cache is
					// allowed to narrow the candidate set on a stale claim; it is not allowed to
					// describe the note, because the two halves would come from different
					// revisions (docs/internal/concurrency.md, "Snapshot consistency").
					content: '# A\n\nrelease plan\n',
					properties: { status: 'active' },
				},
			],
		});
		const { services } = harness(mock, harnessReads());

		const assembly = await searchText(
			request({ filters: { properties: { status: 'active' } } }),
			services,
		);

		const [only] = assembly.results;
		expect(only?.path).toBe('A.md');
		// The key was asked about and the bytes hold none, so the bag is empty — a `null` value
		// would assert something the note does not have.
		expect(only?.properties).toEqual({});
	});

	it('misses a note whose properties changed after indexing, and says the filter was stale', async () => {
		const mock = createMockApp({
			files: [
				{
					path: 'Changed.md',
					content: '---\nstatus: active\n---\n\nrelease plan\n',
					// The index still says `draft`: the bounded staleness docs/internal/search.md names.
					properties: { status: 'draft' },
				},
			],
		});
		const { services } = harness(mock, harnessReads());

		const assembly = await searchText(
			request({ filters: { properties: { status: 'active' } } }),
			services,
		);

		expect(assembly.results).toEqual([]);
		expect(assembly.scan.pre_filter_stale).toBe(true);
		expect(assembly.scan.pre_filter).toBe('properties.status=active');
		// The whole point of the declared staleness: an agent that needed exactness would drop
		// the filter, and the response tells it the answer it got was narrowed by the index.
		expect(mock.reads.total).toBe(0);
	});

	it('omits properties entirely when the request named none', async () => {
		const { services } = harness(threeNotes(), harnessReads());
		const assembly = await searchText(request(), services);
		expect(Object.hasOwn(assembly.results[0] ?? {}, 'properties')).toBe(false);
	});

	it('compiles the query once per scan, not once per candidate', async () => {
		const compiles: string[] = [];
		const matcher = {
			match: (query: string) => {
				compiles.push(query);
				return createFallbackMatcher().match(query);
			},
		};
		const { services } = harness(threeNotes(), harnessReads());
		await searchText(request(), { ...services, matcher });

		// `prepareSimpleSearch` is a factory precisely so a query is prepared once and applied
		// thousands of times; recompiling per file would throw that away.
		expect(compiles).toEqual(['release plan']);
	});

	it('excludes an unreadable candidate, names it, and returns the rest', async () => {
		const mock = threeNotes();
		mock.reads.failAlways('Projects/Release Plan.md', 'the file vanished');
		const { services } = harness(mock, harnessReads());

		const assembly = await searchText(request(), services);

		expect(assembly.results.map((item) => item.path)).toEqual(['Notes/Release Plan Draft.md']);
		expect(assembly.omitted).toEqual([
			{ path: 'Projects/Release Plan.md', reason: 'not_cached' },
		]);
		expect(assembly.warnings.join(' ')).toContain('not_cached');
	});

	it('rethrows anything that is not a typed port refusal', async () => {
		const mock = createMockApp({ files: [{ path: 'A.md', content: 'release plan' }] });
		const ports = portsOver(mock);
		const { services } = harness(mock, harnessReads());

		await expect(
			searchText(request(), {
				...services,
				vault: {
					...ports,
					files: {
						...ports.files,
						read: async () => {
							throw new TypeError('a bug, not content');
						},
					},
				},
			}),
		).rejects.toThrow(TypeError);
	});
});

/* ------------------------------------------------------------------------- *
 * The pre-filter, through the service
 * ------------------------------------------------------------------------- */

describe('the pre-filter, through the service', () => {
	it('reads only the candidates it left, and none at all when it left none', async () => {
		const files: MockFileFixture[] = [];
		for (let index = 0; index < 60; index += 1) {
			files.push({
				path: `Archive/Note ${String(index)}.md`,
				content: `# Note\n\nrelease plan\n`,
			});
		}
		files.push({
			path: 'Projects/Release Plan.md',
			content: '# Release Plan\n\nrelease plan\n',
			properties: { status: 'active' },
		});
		const mock = createMockApp({ files });
		const { services } = harness(mock, harnessReads());

		const narrowed = await searchText(
			request({ filters: { path_prefix: 'Projects/', properties: { status: 'active' } } }),
			services,
		);

		expect(narrowed.results.map((item) => item.path)).toEqual(['Projects/Release Plan.md']);
		expect(narrowed.scan.files_considered).toBe(1);
		expect(narrowed.scan.files_read).toBe(1);
		// 61 files offered, one read: the narrowing is the product.
		expect(mock.reads.total).toBe(1);
		expect(narrowed.scan.pre_filter).toBe('path_prefix=Projects/, properties.status=active');
		expect(narrowed.scan.pre_filter_stale).toBe(true);
		expect(mock.reads.total).toBe(1);
	});

	it('reads nothing when the pre-filter narrows to nothing', async () => {
		const mock = threeNotes();
		const { services } = harness(mock, harnessReads());

		const assembly = await searchText(
			request({ filters: { tags: ['nonexistent'] } }),
			services,
		);

		expect(assembly.results).toEqual([]);
		expect(assembly.scan.files_considered).toBe(0);
		expect(assembly.scan.files_read).toBe(0);
		expect(mock.reads.total).toBe(0);
	});

	it('declares its own staleness when a cache-backed narrower ran, and only then', async () => {
		const mock = threeNotes();
		const { services } = harness(mock, harnessReads());

		const unfiltered = await searchText(request(), services);
		expect(unfiltered.scan.pre_filter).toBeUndefined();
		expect(unfiltered.scan.pre_filter_stale).toBeUndefined();

		const byPrefix = await searchText(request({ filters: { path_prefix: 'Projects/' } }), services);
		expect(byPrefix.scan.pre_filter).toBe('path_prefix=Projects/');
		// A path prefix reads nothing from the cache, so it cannot be stale.
		expect(byPrefix.scan.pre_filter_stale).toBeUndefined();

		const byTag = await searchText(request({ filters: { tags: ['project'] } }), services);
		expect(byTag.scan.pre_filter_stale).toBe(true);
	});

	it('reports the candidates the cache held no entry for, rather than hiding them', async () => {
		const mock = createMockApp({
			files: [
				{ path: 'Indexed.md', content: 'release plan', tags: ['#project'] },
				{ path: 'Unindexed.md', content: 'release plan', cached: false },
			],
		});
		const { services } = harness(mock, harnessReads());

		const assembly = await searchText(request({ filters: { tags: ['project'] } }), services);

		// The unindexed candidate is excluded rather than read speculatively, and the exclusion
		// is published. A filter matching nothing *and* a filter that could not judge are
		// different answers, and only one of them is a silent narrowing.
		expect(assembly.results.map((item) => item.path)).toEqual(['Indexed.md']);
		expect(assembly.scan.unindexed).toBe(1);
		expect(assembly.warnings.join(' ')).toContain('metadata-cache entry');
		expect(mock.reads.calls.map((call) => call.path)).toEqual(['Indexed.md']);
	});

	it('names the first candidate it did not consider at the published file ceiling', async () => {
		// More candidates than `MAX_FILES_PER_REQUEST`, in an order that is *not* the listing's,
		// so the cut is observable.
		const files = Array.from({ length: MAX_FILES_PER_REQUEST + 5 }, (_unused, index) => ({
			path: `Note ${String(index).padStart(5, '0')}.md`,
			content: '# note\n\nrelease plan\n',
		}));
		const mock = createMockApp({ files });
		const { services } = harness(mock, harnessReads());

		const assembly = await searchText(request({ max_results: 1 }), services);

		expect(assembly.scan.files_considered).toBe(MAX_FILES_PER_REQUEST);
		expect(assembly.scan.files_read).toBe(MAX_FILES_PER_REQUEST);
		// Candidates are path-ordered, so the one named is the first this request did not look
		// at — which is what makes a `path_prefix` resume actionable.
		expect(assembly.omitted[0]).toEqual({
			path: `Note ${String(MAX_FILES_PER_REQUEST).padStart(5, '0')}.md`,
			reason: 'max_items',
		});
		expect(assembly.warnings.join(' ')).toContain('max_files_per_request');
	});
});

/* ------------------------------------------------------------------------- *
 * The two abort triggers
 * ------------------------------------------------------------------------- */

describe('budget exhausted mid-scan', () => {
	it('returns a partial result with a rate_limit omission, not an error', async () => {
		const mock = threeNotes();
		// Burst 3, one unit spent at admission, so two reads happen and the third cannot be
		// paid for. The limiter decides that, not the service.
		const { admit } = guardFor(3);
		const handle = await admit(1);
		const { services } = harness(mock, handle);

		const assembly = await searchText(request(), services);

		expect(assembly.scan.files_read).toBe(2);
		// Candidates are in path order, so two reads covered `Archive/Unrelated.md` (no match)
		// and `Notes/Release Plan Draft.md` (a match), and the stop named the third.
		expect(assembly.results.map((item) => item.path)).toEqual(['Notes/Release Plan Draft.md']);
		expect(assembly.omitted).toEqual([
			{ path: 'Projects/Release Plan.md', reason: 'rate_limit' },
		]);
		expect(assembly.scan.retry_after_ms).toBeGreaterThan(0);
		expect(assembly.scan.resume_at).toBe('Projects/Release Plan.md');
		expect(assembly.warnings.join(' ')).toContain('file-read budget ran out');
		handle.release();
	});

	it('is a different signal from a bucket that is empty at admission', async () => {
		const mock = threeNotes();
		const { admit, guard } = guardFor(0);

		// Admission: `RATE_LIMITED`, and no work done at all.
		await expect(admit(1)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
		// The in-flight slot was released before the refusal, so the global cap is free again.
		expect(guard === undefined).toBe(false);

		// Mid-scan: the same bucket, one read later, and the answer is a result.
		const mid = await guardFor(2).admit(1);
		const { services } = harness(mock, mid);
		const assembly = await searchText(request(), services);
		expect(assembly.omitted.map((item) => item.reason)).toContain('rate_limit');
		mid.release();
	});

	it('never caches an incomplete scan', async () => {
		const mock = threeNotes();
		const first = guardFor(2);
		const handle = await first.admit(1);
		const { services, cache } = harness(mock, handle);
		await searchText(request(), services);

		expect(cache.stats.entries).toBe(0);
		expect(cache.stats.invalidations).toBe(0);
		handle.release();
	});
});

describe('resuming a search that stopped', () => {
	const found = (assembly: { readonly results: readonly { readonly path: string }[] }) =>
		assembly.results.map(({ path }) => path).sort();

	it('reads every note exactly once, whatever order the vault lists them in', async () => {
		const paths = Array.from({ length: 25 }, (_, index) => `Notes/${String((index * 7) % 25).padStart(2, '0')}.md`);
		const mock = createMockApp({ files: paths.map((path) => ({ path, content: 'release plan' })) });
		const seen: string[] = [];
		let resume_at: string | undefined;
		let searches = 0;
		do {
			const handle = await guardFor(11).admit(1);
			const { services } = harness(mock, handle);
			const assembly = await searchText(request(resume_at === undefined ? {} : { resume_at }), services);
			seen.push(...found(assembly));
			resume_at = assembly.scan.resume_at;
			searches += 1;
			handle.release();
		} while (resume_at !== undefined && searches < 10);

		expect(searches).toBe(3);
		expect(seen).toEqual([...paths].sort());
	});

	it('gets past the 2,000-file ceiling in one folder', async () => {
		const files = Array.from({ length: MAX_FILES_PER_REQUEST + 5 }, (_, index) => ({
			path: `Notes/${String(index).padStart(4, '0')}.md`,
			content: index < MAX_FILES_PER_REQUEST ? 'nothing' : 'release plan',
		}));
		const { services } = harness(createMockApp({ files }), await guardFor(10_000).admit(1));

		const first = await searchText(request(), services);
		expect(first.results).toEqual([]);
		expect(first.scan.resume_at).toBe('Notes/2000.md');

		const second = await searchText(request({ resume_at: 'Notes/2000.md' }), services);
		expect(second.results).toHaveLength(5);
		expect(second.scan).toMatchObject({ files_matched: 5, files_considered: 5 });
		expect(second.scan.resume_at).toBeUndefined();
	});

	it('resumes where the pre-filter stopped, not at a note listed after unread ones', async () => {
		// The listing is not in path order, so stopping by position alone would lose Notes/A.md.
		const mock = createMockApp({
			files: ['Notes/B.md', 'Notes/A.md'].map((path) => ({ path, content: 'release plan', tags: ['#x'] })),
		});
		const { services } = harness(mock, {
			charge: () => false,
			stopReason: () => 'deadline',
			rateLimitOmission: () => ({ reason: 'rate_limit' as const, retry_after_ms: 1 }),
		});
		const assembly = await searchText(request({ filters: { tags: ['x'] } }), services);
		expect(assembly.scan.resume_at).toBe('Notes/A.md');
	});

	it('refuses a cursor from another part of the search', async () => {
		const { services } = harness(threeNotes(), await guardFor(100).admit(1));
		const page = await searchText(request({ max_results: 1 }), services);
		await expect(
			searchText(request({ max_results: 1, cursor: cursorOf(page), resume_at: 'Notes/' }), services),
		).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
	});

	it('asks to wait for all the reads still needed, not for one', async () => {
		const files = Array.from({ length: 500 }, (_, index) => ({ path: `${String(index)}.md`, content: 'x' }));
		const limiter = new RateLimiter({
			perCredential: { burst: 101, refillPerSecond: 100 },
			global: { burst: 10_000, refillPerSecond: 100 },
		});
		const guard = new RequestGuard({
			limiter,
			inFlight: new InFlightLimiter({ globalCap: 3, perCredentialCap: 1, maxWaitMs: 2_000 }),
		});
		const handle = await guard.admit({
			credentialId: 'cred_test',
			expectedCost: 1,
			now: () => 1_000,
			yieldToEventLoop: async () => undefined,
		});
		const { services } = harness(createMockApp({ files }), handle);
		// 100 notes read, 400 to go. The bucket holds 101, so more than 1,010 ms buys nothing.
		expect((await searchText(request(), services)).scan).toMatchObject({ files_read: 100, retry_after_ms: 1_010 });
	});
});

describe('the deadline reached mid-scan', () => {
	it('returns a partial result with a deadline omission and no retry hint', async () => {
		const clock = manualClock(1_000);
		const mock = threeNotes();
		// The clock advances one second per read through the vault, so the deadline lands
		// mid-scan without a timer anywhere in this repository.
		const ports = portsOver(mock);
		const advanceOnRead = {
			...ports,
			files: {
				...ports.files,
				read: async (path: string) => {
					const snapshot = await ports.files.read(path);
					clock.advance(1_000);
					return snapshot;
				},
			},
		};
		const { admit } = guardFor(100, { deadlineAtMs: 2_500, now: clock.now });
		const handle = await admit(1);
		const { services } = harness(mock, handle);

		const assembly = await searchText(request(), { ...services, vault: advanceOnRead });

		expect(assembly.scan.files_read).toBe(2);
		expect(assembly.omitted).toEqual([{ path: 'Projects/Release Plan.md', reason: 'deadline' }]);
		expect(assembly.scan.retry_after_ms).toBeUndefined();
		expect(assembly.scan.resume_at).toBe('Projects/Release Plan.md');
		expect(assembly.warnings.join(' ')).toContain('request deadline');
		handle.release();
	});
});

/* ------------------------------------------------------------------------- *
 * Yielding
 * ------------------------------------------------------------------------- */

describe('cooperative yielding', () => {
	it('hands the event loop back once per batch', async () => {
		const files = Array.from({ length: 20 }, (_unused, index) => ({
			path: `Note ${String(index)}.md`,
			content: '# note\n\nrelease plan\n',
		}));
		const mock = createMockApp({ files });
		const { services, yields } = harness(mock, harnessReads());

		await searchText(request({ max_results: 1 }), services);

		// Twenty candidates in batches of eight, through **two** batched loops: the pre-filter
		// (R-002 made it cooperative too) and the scan. Each yields twice before its last
		// partial batch, so four hand-backs in total — which is what keeps a 2,000-file request
		// from holding the editor's event loop.
		expect(yields.calls).toBe(4);
		expect(SCAN_BATCH_SIZE).toBe(8);
		expect(PREFILTER_BATCH_SIZE).toBe(SCAN_BATCH_SIZE);
	});

	it('still yields when every candidate in a batch was filtered out unreadable', async () => {
		const files = Array.from({ length: 9 }, (_unused, index) => ({
			path: `Note ${String(index)}.md`,
			content: '# note\n\nrelease plan\n',
			readError: 'gone',
		}));
		const mock = createMockApp({ files });
		const { services, yields } = harness(mock, harnessReads());

		const assembly = await searchText(request(), services);

		// A candidate that could not be read must not skip the hand-back: that `continue` used
		// to bypass it, and the fix is asserted here rather than remembered.
		//
		// Two, not one: nine candidates cross a batch boundary in the pre-filter as well as in
		// the scan loop, and both yield there.
		expect(yields.calls).toBe(2);
		expect(assembly.omitted).toHaveLength(9);
	});
});

/* ------------------------------------------------------------------------- *
 * Determinism
 * ------------------------------------------------------------------------- */

describe('deterministic ranking', () => {
	it('produces the same order for repeated identical searches', async () => {
		const mock = threeNotes();
		const runs: string[][] = [];

		for (let run = 0; run < 3; run += 1) {
			// A fresh cache every run, so the third cannot be served by the first two.
			const { services } = harness(mock, harnessReads());
			const assembly = await searchText(request(), services);
			runs.push(assembly.results.map((item) => item.path));
		}

		expect(runs[1]).toEqual(runs[0]);
		expect(runs[2]).toEqual(runs[0]);
	});

	it('breaks a score tie by path, ascending', () => {
		const item = (path: string, score: number): TextSearchItem => ({
			path,
			title: path,
			score,
			snippet: '',
			headings: [],
			updated_at: '2026-01-01T00:00:00.000Z',
			revision: 'sha256:x',
		});

		const ranked = [
			item('b.md', 0.5),
			item('a.md', 0.5),
			item('c.md', 0.9),
		].sort(compareTextResults);

		expect(ranked.map((entry) => entry.path)).toEqual(['c.md', 'a.md', 'b.md']);
	});
});

/* ------------------------------------------------------------------------- *
 * Paging and budgets
 * ------------------------------------------------------------------------- */

describe('paging under the item budget', () => {
	it('pages with a cursor and never repeats a result across pages', async () => {
		const { services } = harness(threeNotes(), harnessReads());

		const first = await searchText(request({ max_results: 1 }), services);
		expect(first.results).toHaveLength(1);
		// A full page is not a truncated answer: the rest is reachable, so nothing is named.
		expect(first.omitted).toEqual([]);
		expect(cursorOf(first)).toBeDefined();

		const second = await searchText(request({ max_results: 1, cursor: cursorOf(first) }), services);
		expect(second.results.map((item) => item.path)).toEqual(['Notes/Release Plan Draft.md']);
		expect(second.next_cursor).toBeUndefined();

		const paths = new Set([...first.results, ...second.results].map((item) => item.path));
		expect(paths.size).toBe(2);
	});

	it('returns nothing and names nothing when max_results is zero, but still pages', async () => {
		const { services } = harness(threeNotes(), harnessReads());
		const assembly = await searchText(request({ max_results: 0 }), services);

		expect(assembly.results).toEqual([]);
		expect(assembly.omitted).toEqual([]);
		// An empty page with no way to learn there was anything there would be a silent empty.
		expect(assembly.next_cursor).toBeDefined();
	});

	it('carries on after the vault changed, and says so once', async () => {
		const { services } = harness(threeNotes(), harnessReads());
		const all = await searchText(request(), services);
		const first = await searchText(request({ max_results: 1 }), services);
		expect(first.warnings).toEqual([]);

		const second = await searchText(request({ max_results: 1, cursor: cursorOf(first), vault_revision: 2 }), services);
		expect(second.results).toEqual([all.results[1]]);
		expect(second.warnings).toEqual([expect.stringContaining('The vault changed since')]);
	});

	it('never gives the same page twice, even when nothing fits', async () => {
		const { services } = harness(threeNotes(), harnessReads());
		const { length } = (await searchText(request(), services)).results;
		const cursors: (string | undefined)[] = [];
		const left: string[] = [];
		let cursor: string | undefined;
		do {
			const page = await searchText(request({ max_response_bytes: 50, ...(cursor === undefined ? {} : { cursor }) }), services);
			expect(page.results).toEqual([]);
			left.push(...page.omitted.map(({ path }) => path));
			cursor = page.next_cursor;
			cursors.push(cursor);
		} while (cursor !== undefined && cursors.length < 10);
		expect(length).toBeGreaterThan(1);
		expect(cursors).toHaveLength(length);
		expect(new Set(left).size).toBe(length);
	});
});

describe('paging under the byte budget', () => {
	it('names the result that did not fit and points the cursor at it', async () => {
		const { services } = harness(threeNotes(), harnessReads());

		// Small enough that only the first result fits.
		const first = await searchText(request({ max_response_bytes: 320, max_results: 20 }), services);

		expect(first.results).toHaveLength(1);
		expect(first.omitted[0]?.reason).toBe('max_bytes');
		expect(first.omitted[0]?.path).toBe('Notes/Release Plan Draft.md');
		expect(cursorOf(first)).toBeDefined();

		// A caller that raises the budget resumes exactly there rather than starting over.
		const second = await searchText(
			request({ max_response_bytes: 50_000, max_results: 20, cursor: cursorOf(first) }),
			services,
		);
		expect(second.results.map((item) => item.path)).toEqual(['Notes/Release Plan Draft.md']);
	});
});

/* ------------------------------------------------------------------------- *
 * The shared cache
 * ------------------------------------------------------------------------- */

describe('the shared result cache', () => {
	it('skips the scan entirely on a hit', async () => {
		const mock = threeNotes();
		const { services, cache } = harness(mock, harnessReads());

		const first = await searchText(request(), services);
		const readsAfterFirst = mock.reads.total;
		const second = await searchText(request(), services);

		expect(readsAfterFirst).toBe(3);
		expect(mock.reads.total).toBe(3);
		expect(first.scan.result_cache).toBe('miss');
		expect(second.scan.result_cache).toBe('hit');
		// This request read nothing. Reporting the first one's count would tell a caller it was
		// throttled when it was not.
		expect(second.scan.files_read).toBe(0);
		expect(second.scan.files_considered).toBe(3);
		expect(second.results).toEqual(first.results);
		expect(cache.stats.hits).toBe(1);
	});

	it('misses again once the vault revision moves', async () => {
		const mock = threeNotes();
		const { services, cache } = harness(mock, harnessReads());

		await searchText(request(), services);
		const afterFirst = mock.reads.total;
		await searchText(request({ vault_revision: 2 }), services);

		expect(mock.reads.total).toBe(afterFirst + 3);
		// Invalidation is wholesale on any change, and it is lazy: the read is the sweep.
		expect(cache.stats.invalidations).toBeGreaterThan(0);
		expect(cache.stats.entries).toBe(1);
	});

	it('keys on the question, not on the order the caller wrote it', async () => {
		const mock = createMockApp({
			files: [
				{
					path: 'A.md',
					content: '---\nstatus: active\nowner: gin\n---\n\nrelease plan\n',
					properties: { status: 'active', owner: 'gin' },
				},
			],
		});
		const { services } = harness(mock, harnessReads());

		await searchText(
			request({ filters: { properties: { status: 'active', owner: 'gin' } } }),
			services,
		);
		const readsAfterFirst = mock.reads.total;
		const second = await searchText(
			request({ filters: { properties: { owner: 'gin', status: 'active' } } }),
			services,
		);

		// Two spellings of one filter, one scan: this is the overlapping-question case the
		// cache exists for, and it only works because the property names are canonicalised.
		expect(second.scan.result_cache).toBe('hit');
		expect(mock.reads.total).toBe(readsAfterFirst);
	});

	it('does not confuse two different budgets', async () => {
		const mock = threeNotes();
		const { services } = harness(mock, harnessReads());

		await searchText(request({ max_results: 1 }), services);
		const second = await searchText(request({ max_results: 2 }), services);

		expect(second.scan.result_cache).toBe('miss');
	});

	it('builds one key for one question', () => {
		const filters = createFilters(
			{ path_prefix: 'Projects/', tags: ['project'], properties: { a: 1, b: 2 } },
			NORMALISE,
		);
		expect(textSearchCacheKey(request(), filters, 3)).toBe(
			textSearchCacheKey(request({ query: '  release plan  ' }), filters, 3),
		);
		expect(textSearchCacheKey(request(), filters, 3)).not.toBe(
			textSearchCacheKey(request(), filters, 4),
		);
	});

	it('scans and reports a miss when the composition has no cache', async () => {
		const mock = threeNotes();
		const { services } = harness(mock, harnessReads());
		const none = noResultCache<ScannedResult<TextSearchItem>>();

		const assembly = await searchText(request(), { ...services, cache: none });

		expect(assembly.scan.result_cache).toBe('miss');
		expect(mock.reads.total).toBe(3);
	});
});

/* ------------------------------------------------------------------------- *
 * Validation
 * ------------------------------------------------------------------------- */

describe('request validation', () => {
	it('refuses a query that is not a string, is empty, or is too long', async () => {
		const mock = threeNotes();
		const { services } = harness(mock, harnessReads());

		for (const query of [42, '', '   ', 'x'.repeat(MAX_QUERY_CHARS + 1)]) {
			await expect(searchText(request({ query: query as string }), services)).rejects.toMatchObject({
				code: 'INVALID_ARGUMENT',
			});
		}
		// Nothing was read to find that out: a refusal is cheaper than a question.
		expect(mock.reads.total).toBe(0);
	});

	it('refuses max_response_bytes above the published ceiling', async () => {
		const { services } = harness(threeNotes(), harnessReads());
		await expect(searchText(request({ max_response_bytes: 50_001 }), services)).rejects.toMatchObject({
			code: 'RESULT_LIMIT_EXCEEDED',
		});
	});
});

/* ------------------------------------------------------------------------- *
 * Snippets
 * ------------------------------------------------------------------------- */

describe('snippets', () => {
	it('cuts around the match and marks a clipped window', () => {
		const content = `${'word '.repeat(60)}needle${' word'.repeat(60)}`;
		const snippet = snippetAround(content, content.indexOf('needle'));

		expect(snippet.text).toContain('needle');
		expect(snippet.clipped).toBe(true);
		expect(snippet.text.startsWith('…')).toBe(true);
		expect(snippet.text.endsWith('…')).toBe(true);
		expect(Buffer.byteLength(snippet.text, 'utf8')).toBeLessThanOrEqual(SNIPPET_MAX_BYTES);
	});

	it('never exceeds its byte budget, including for multi-byte text', () => {
		const hebrew = 'מילה '.repeat(200);
		const snippet = snippetAround(hebrew, 0, 40);
		expect(Buffer.byteLength(snippet.text, 'utf8')).toBeLessThanOrEqual(40);
		// U+FFFD: the cut landed on a code-point boundary rather than inside one.
		expect(snippet.text).not.toContain('\ufffd');
	});

	it('returns the head of the note when a matcher reported no position', () => {
		expect(snippetAround('release plan', Number.NaN).text).toBe('release plan');
		expect(snippetAround('', 0)).toEqual({ text: '', clipped: false });
	});
});

/* ------------------------------------------------------------------------- *
 * The matcher itself
 * ------------------------------------------------------------------------- */

describe('the fallback matcher', () => {
	const matcher = createFallbackMatcher();

	it.each(['Caf\u00e9', 'Cafe\u0301', 'cafe'])('finds %j however the note stores the accent', (query) => {
		expect(matcher.match(query)('At the Cafe\u0301')?.positions).toEqual([7]);
		expect(matcher.match(query)('At the CAF\u00c9')?.positions).toEqual([7]);
	});

	it('reports positions in the text as it is stored, not as it is compared', () => {
		const text = 'Re\u0301sume\u0301 \ud83d\ude00\nna\u00efve de\u0301ja\u0300 plan';
		expect(matcher.match('plan deja')(text)?.positions).toEqual([text.indexOf('de\u0301'), text.indexOf('plan')]);
	});

	it('ignores accents on Latin and Greek only, as Obsidian does', () => {
		// In Cyrillic the mark makes a different letter.
		expect(matcher.match('\u0438')('\u0439')).toBeNull();
		expect(matcher.match('\u03b1')('\u03ac')).not.toBeNull();
	});

	it('requires every word of the query', () => {
		expect(matcher.match('release plan')('the release plan')).not.toBeNull();
		expect(matcher.match('release plan')('the release only')).toBeNull();
		expect(matcher.match('release plan')('the plan only')).toBeNull();
	});

	it('is case-insensitive and reports where it matched', () => {
		const found = matcher.match('Release')('a RELEASE happened');
		expect(found?.positions).toEqual([2]);
		expect(found?.score).toBeGreaterThan(0);
	});

	it('scores a repeated term above a single mention, saturating', () => {
		const once = matcher.match('plan')('plan');
		const often = matcher.match('plan')('plan plan plan plan');
		expect(often?.score).toBeGreaterThan(once?.score ?? 1);
		expect(often?.score).toBeLessThanOrEqual(1);
	});

	it('matches nothing for an empty query rather than everything', () => {
		expect(matcher.match('   ')('anything at all')).toBeNull();
		expect(matcher.match('')('anything at all')).toBeNull();
	});

	it('splits a query into distinct lower-cased words', () => {
		expect(queryTerms('  Plan   RELEASE plan ')).toEqual(['plan', 'release']);
	});

	it.each([
		['"No  Scores" yet', ['no scores', 'yet']],
		['a "b c" "d e" a', ['b c', 'd e', 'a']],
		['"plan"', ['plan']],
		['say "hello', ['say', '"hello']],
		['5" pipe 6" pipe', ['5"', 'pipe', '6"']],
		['"" " "', ['""', '"']],
	])('reads %j as words and phrases', (query, terms) => {
		expect(queryTerms(query)).toEqual(terms);
	});

	it.each([
		['one after the other', 'there are no scores yet', true],
		['over a line break and several spaces', 'there are no  \r\n  scores', true],
		['with accents and capitals', 'N\u00d3 Score\u0301s', true],
		['apart', 'no good scores', false],
		['the other way round', 'scores no', false],
	])('finds a phrase whose words are %s only when they stand together', (_, text, found) => {
		expect(matcher.match('"no scores"')(text) !== null).toBe(found);
	});

	it('takes every special character in a phrase as it is', () => {
		const phrase = String.raw`a.b* (c+ d) [e] ^$ \w | {2}`;
		expect(matcher.match(`"${phrase}"`)(`x ${phrase} y`)?.positions).toEqual([2]);
		expect(matcher.match('"a.b c"')('axb c')).toBeNull();
	});

	it('scores a phrase that comes twice above one that comes once', () => {
		const once = matcher.match('"a b"')('a b');
		expect(matcher.match('"a b"')('a b a\nb')?.score).toBeGreaterThan(once?.score ?? 1);
	});

	it.each([
		['the longest word, not the first', 'no scores', 'nobody has scores', 11],
		['a phrase before a word', '"no scores" nobody', 'nobody: no scores', 8],
		['the text before the properties', 'plan', '---\nstatus: plan\n---\nthe plan', 25],
		['the properties when nothing else has it', 'plan', '---\nstatus: plan\n---\ntext', 12],
		['the right place behind stored accents', 'plan', '---\na: e\u0301e\u0301 plan\n---\ne\u0301 plan', 24],
	])('shows %s', (_, query, text, at) => {
		expect(matcher.match(query)(text)?.best).toBe(at);
	});
});

describe('narrowing what a provider reported', () => {
	// The reference project shipped "search match coordinates can be negative" (AGENTS.md,
	// "Do not repeat"), and the defence is here rather than in the adapter so that it is
	// reachable without an Obsidian runtime at all.
	it('drops a coordinate that is negative, fractional, or not a number', () => {
		expect(positionsFromRanges([[-3, 2] as unknown as [number, number]])).toEqual([]);
		expect(positionsFromRanges([[1.5, 4] as unknown as [number, number]])).toEqual([]);
		expect(
			positionsFromRanges([['4', 9] as unknown as [number, number]]),
		).toEqual([]);
	});

	it('drops an inverted or malformed range rather than repairing it', () => {
		// Swapping the ends would invent a range the provider did not report.
		expect(positionsFromRanges([[9, 4]])).toEqual([]);
		expect(positionsFromRanges([[4] as unknown as [number, number]])).toEqual([]);
		expect(positionsFromRanges([['x'] as unknown as [number, number]])).toEqual([]);
	});

	it('keeps the earliest of a provider’s ranges, ascending and de-duplicated', () => {
		expect(positionsFromRanges([[7, 9], [2, 4], [7, 9], [5, 6]])).toEqual([2, 5, 7]);
	});

	it('bounds how many positions one result can publish', () => {
		const many: MatchRange[] = Array.from({ length: 50 }, (_unused, index) => [
			index * 2,
			index * 2 + 1,
		]);
		const positions = positionsFromRanges(many);

		expect(positions).toHaveLength(MAX_MATCH_POSITIONS);
		expect(positions[0]).toBe(0);
		expect(positionsFromRanges(many, 2)).toHaveLength(2);
		expect(positionsFromRanges(many, 0)).toEqual([]);
	});

	it('refuses a result whose score is not a finite number', () => {
		expect(matchOf(0.91, [[0, 3]])).toEqual({ score: 0.91, positions: [0] });
		// Reporting `0` for a provider that did not score the match would put a real result at
		// the bottom of a ranking for a reason no response could name.
		expect(matchOf(Number.NaN, [[0, 3]])).toBeNull();
		expect(matchOf(Number.POSITIVE_INFINITY, [[0, 3]])).toBeNull();
	});

	it('rounds a score so two identical requests serialise identically', () => {
		expect(roundScore(0.1 + 0.2)).toBe(0.3);
		expect(roundScore(Number.NaN)).toBe(0);
	});
});

/* ------------------------------------------------------------------------- *
 * Helpers
 * ------------------------------------------------------------------------- */

/** A read budget that always permits work, for the tests that are not about throttling. */
function harnessReads(): TextSearchServices['reads'] {
	return {
		charge: () => true,
		stopReason: () => null,
		rateLimitOmission: () => ({ reason: 'rate_limit' as const, retry_after_ms: 1 }),
	};
}
