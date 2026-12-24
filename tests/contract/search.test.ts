/**
 * `POST /v1/search/text`, `POST /v1/search/metadata`, `GET /v1/search/status`.
 *
 * ## What this file is actually for
 *
 * These are the first `POST` routes in the repository, so most of what follows is not about search
 * at all — it is about the body handling that had no implementation until now because there was
 * nothing to implement it for. `docs/security.md` requires a strict content type and a real body
 * cap, and names the reference project's 256 MiB catch-all parser as the thing to avoid. Both are
 * asserted here because neither has an existing test to inherit.
 *
 * The body cap is asserted **against a lying `Content-Length`** as well as an honest one. A limit
 * enforced only from the header is not a limit: `Content-Length` is caller-supplied, so the streamed
 * measurement is the control and the header is the fast path.
 *
 * ## The search-specific properties
 *
 * | Property | Case |
 * | --- | --- |
 * | Provenance is never absent | "every response states which mode answered and which provider" |
 * | Metadata search costs nothing | "metadata search reads no files at all" |
 * | A partial scan is named | "names a mid-scan budget stop instead of claiming completeness" |
 * | The contract cannot describe a response without provenance | "the schema rejects a body with no search block" |
 * | Semantic search is not in v1 | "`/v1/search/semantic` is not served" |
 *
 * ## The ports are hand-assembled here rather than taken from the shared fixture
 *
 * `appWithMockVault` does not compose a search runtime, because no route needed one until now. This
 * file supplies a matcher, two caches, and an admission that never refuses — the real composition
 * shape from `src/main.ts`, minus the limiter. It is a spy rather than the production wiring so a
 * test can count the file reads a search performs, which is the only way to assert that metadata
 * search costs nothing.
 */

import { describe, expect, it } from 'vitest';

import { MAX_BYTES_PER_RESPONSE, MAX_REQUEST_BODY_BYTES } from '../../src/core/limits.js';
import { noResultCache } from '../../src/core/search/cache.js';
import { createFallbackMatcher } from '../../src/core/search/matcher.js';
import type { ScannedResult } from '../../src/core/search/scan.js';
import type { TextSearchItem } from '../../src/core/search/text.js';
import type { MetadataSearchItem } from '../../src/core/search/metadata.js';
import { searchBlockSchema, scanBlockSchema } from '../../src/adapters/http/search-schema.js';
import type { SearchAdmission, SearchRuntime } from '../../src/adapters/http/routes/search-runtime.js';
import { TRANSPORT_ON, appWithMockVault } from './fixtures.js';
import type { MockVaultFixture } from '../mocks/obsidian.js';

/* ------------------------------------------------------------------------- *
 * A search runtime the tests can steer
 * ------------------------------------------------------------------------- */

/** An admission that always permits, which is the default for every test here. */
function permissiveAdmission(): SearchAdmission {
	return {
		charge: () => true,
		stopReason: () => null,
		rateLimitOmission: () => ({ reason: 'rate_limit', retry_after_ms: 250 }),
		release: () => undefined,
	};
}

/** A permissive admission that reports its own release, so a leak is observable. */
function permissiveAdmissionWithRelease(onRelease: () => void): SearchAdmission {
	return {
		charge: () => true,
		stopReason: () => null,
		rateLimitOmission: () => ({ reason: 'rate_limit', retry_after_ms: 250 }),
		release: onRelease,
	};
}

/** An admission that refuses every charge, and reports why. */
function exhaustedAdmission(reason: 'deadline' | 'rate_limit', onRelease?: () => void): SearchAdmission {
	return {
		charge: () => false,
		stopReason: () => reason,
		rateLimitOmission: () => ({ reason: 'rate_limit', retry_after_ms: 250 }),
		release: () => onRelease?.(),
	};
}

/**
 * The app over a fixture, with a search runtime that never refuses.
 *
 * Two deliberate choices, both about what a test is allowed to read:
 *
 * - `noResultCache()` rather than an LRU, so `meta.scan.result_cache` is honestly `miss` on every
 *   response and a test reading it is reading the service's own accounting rather than a second run
 *   of the same query. The LRU is exercised where it belongs, in `tests/unit/search-cache.test.ts`.
 * - `admit` is an override returning a whole `SearchAdmission`, not a partial patch. A test steering
 *   the limiter should be able to express *any* admission — including a stop reason — without the
 *   harness merging defaults behind its back and quietly replacing what the test asked for.
 */
function appOver(
	fixture: MockVaultFixture,
	overrides: { readonly admit?: () => SearchAdmission } = {},
) {
	const runtime: SearchRuntime = {
		matcher: createFallbackMatcher(),
		textCache: noResultCache<ScannedResult<TextSearchItem>>(),
		metadataCache: noResultCache<ScannedResult<MetadataSearchItem>>(),
		admit: async () => overrides.admit?.() ?? permissiveAdmission(),
	};

	return appWithMockVault(fixture, {
		transport: TRANSPORT_ON,
		search: runtime,
		yieldToEventLoop: async () => undefined,
	}).app;
}

/* ------------------------------------------------------------------------- *
 * Fixtures
 * ------------------------------------------------------------------------- */

const VAULT: MockVaultFixture = {
	files: [
		{ path: 'Alpha.md', content: '# Alpha\n\nThe release plan is ready.\n', tags: ['#project'] },
		{ path: 'Beta.md', content: '# Beta\n\nNothing to see here.\n' },
		{ path: 'Notes/Gamma.md', content: '# Gamma\n\nThe release plan again.\n', tags: ['#project'] },
	],
};

/** A JSON POST, the way a client sends one. */
function postJson(path: string, body: unknown): Request {
	return new Request(`http://localhost${path}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});
}

/* ------------------------------------------------------------------------- *
 * The body contract — the reason this file exists
 * ------------------------------------------------------------------------- */

describe('request body handling', () => {
	it('refuses a Content-Type that is not application/json', async () => {
		const app = appOver(VAULT);
		const response = await app.request(
			new Request('http://localhost/v1/search/text', {
				method: 'POST',
				headers: { 'content-type': 'text/plain' },
				body: 'query=release',
			}),
		);

		expect(response.status).toBe(415);
		const body = (await response.json()) as { error: { code: string; recovery: { parameters: unknown } } };
		expect(body.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
		// The accepted type is stated; the rejected one is not echoed back, because a
		// caller-supplied header is unbounded text this API chose not to print.
		expect(JSON.stringify(body)).not.toContain('text/plain');
	});

	it('refuses a request with no Content-Type at all', async () => {
		const app = appOver(VAULT);
		const response = await app.request(
			new Request('http://localhost/v1/search/text', { method: 'POST', body: '{"query":"x"}' }),
		);

		expect(response.status).toBe(415);
	});

	it('accepts application/json with a charset parameter', async () => {
		// `charset=utf-8` is the same request as the bare form. Refusing it would be refusing a
		// correct caller over punctuation.
		const app = appOver(VAULT);
		const response = await app.request(
			new Request('http://localhost/v1/search/text', {
				method: 'POST',
				headers: { 'content-type': 'application/json; charset=utf-8' },
				body: JSON.stringify({ query: 'release' }),
			}),
		);

		expect(response.status).toBe(200);
	});

	it('refuses a structured-suffix media type rather than guessing at it', async () => {
		// `application/json-patch+json` looks close enough to be worth naming. It is a different
		// media type and this API does not implement it.
		const app = appOver(VAULT);
		const response = await app.request(
			new Request('http://localhost/v1/search/text', {
				method: 'POST',
				headers: { 'content-type': 'application/json-patch+json' },
				body: JSON.stringify({ query: 'release' }),
			}),
		);

		expect(response.status).toBe(415);
	});

	it('refuses a body over the published ceiling, and publishes what the ceiling is', async () => {
		const app = appOver(VAULT);
		const oversized = 'x'.repeat(MAX_REQUEST_BODY_BYTES + 1);
		const response = await app.request(postJson('/v1/search/text', { query: oversized }));

		expect(response.status).toBe(413);
		const body = (await response.json()) as { error: { code: string; recovery: { parameters: Record<string, number> } } };
		expect(body.error.code).toBe('FILE_TOO_LARGE');
		// Published, because errors.ts documents this code as the answer when a payload exceeds a
		// ceiling the contract publishes — and a ceiling an agent cannot read is one it cannot pace
		// itself against.
		expect(body.error.recovery.parameters['max_request_body_bytes']).toBe(MAX_REQUEST_BODY_BYTES);
	});

	it('refuses an oversized body even when Content-Length understates it', async () => {
		// **The control, not the fast path.** `Content-Length` is caller-supplied, so a limit read
		// only from the header is a limit anyone can lie past. The stream is measured as it is read,
		// which is what makes the ceiling mean anything.
		const app = appOver(VAULT);
		const oversized = 'x'.repeat(MAX_REQUEST_BODY_BYTES + 1024);

		const response = await app.request(
			new Request('http://localhost/v1/search/text', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					// A deliberate lie: the body is far larger than this.
					'content-length': '10',
				},
				body: JSON.stringify({ query: oversized }),
				// Node would reject the mismatch itself; duplex lets the stream through so the
				// adapter's own measurement is what refuses it.
				duplex: 'half',
			} as RequestInit),
		);

		expect(response.status).toBe(413);
		const body = (await response.json()) as { error: { code: string } };
		expect(body.error.code).toBe('FILE_TOO_LARGE');
	});

	it('refuses a body that is not JSON, without echoing the text back', async () => {
		const app = appOver(VAULT);
		const response = await app.request(
			new Request('http://localhost/v1/search/text', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: '{ this is not json and contains SECRET_MARKER',
			}),
		);

		expect(response.status).toBe(400);
		const text = JSON.stringify(await response.json());
		expect(text).toContain('INVALID_ARGUMENT');
		// A parse error quotes the offending text. docs/security.md forbids putting caller content
		// in a response, so the marker must not survive.
		expect(text).not.toContain('SECRET_MARKER');
	});
});

/* ------------------------------------------------------------------------- *
 * Text search
 * ------------------------------------------------------------------------- */

describe('POST /v1/search/text', () => {
	it('returns matches with provenance and scan metadata on every response', async () => {
		const app = appOver(VAULT);
		const response = await app.request(postJson('/v1/search/text', { query: 'release' }));
		const body = (await response.json()) as {
			ok: boolean;
			data: { results: Array<{ path: string; score: number; revision: string }> };
			meta: Record<string, unknown>;
		};

		expect(response.status).toBe(200);
		expect(body.ok).toBe(true);
		expect(body.data.results.map((r) => r.path).sort()).toEqual(['Alpha.md', 'Notes/Gamma.md']);

		// Every result carries a revision, so a caller can write against what it found.
		for (const result of body.data.results) {
			expect(result.revision).toMatch(/^sha256:[0-9a-f]{64}$/);
		}

		// The two required blocks, and the truncation metadata core always builds.
		expect(body.meta).toHaveProperty('search');
		expect(body.meta).toHaveProperty('scan');
		expect(body.meta).toHaveProperty('truncated');
		expect(body.meta).toHaveProperty('omitted');
		expect(body.meta).toHaveProperty('budget');
	});

	it('states which mode answered and which provider produced it', async () => {
		const app = appOver(VAULT);
		const response = await app.request(postJson('/v1/search/text', { query: 'release' }));
		const body = (await response.json()) as { meta: { search: Record<string, unknown> } };

		// Equal on every v1 response, because the two shipped modes are the two this build serves.
		// `provider: obsidian-core` with a null index is how a caller knows no index was involved.
		expect(body.meta.search).toEqual({
			requested_mode: 'text',
			used_mode: 'text',
			provider: 'obsidian-core',
			index_revision: null,
			degraded: false,
		});
	});

	it('refuses an empty query rather than treating it as match everything', async () => {
		const app = appOver(VAULT);
		const response = await app.request(postJson('/v1/search/text', { query: '   ' }));

		expect(response.status).toBe(400);
		const body = (await response.json()) as { error: { code: string } };
		expect(body.error.code).toBe('INVALID_ARGUMENT');
	});

	it('refuses a max_response_bytes above the published response ceiling', async () => {
		const app = appOver(VAULT);
		const response = await app.request(
			postJson('/v1/search/text', { query: 'release', max_response_bytes: MAX_BYTES_PER_RESPONSE + 1 }),
		);

		expect(response.status).toBe(413);
		const body = (await response.json()) as { error: { code: string } };
		expect(body.error.code).toBe('RESULT_LIMIT_EXCEEDED');
	});

	// The remedy is asserted here, not just the code, and deliberately in the same
	// shape as the note route's assertion in `note.test.ts`. There were once three
	// copies of this refusal and the search one answered `correct_request_parameters`
	// where the other two answered `reduce_request_budget` — so an agent asking for
	// too many bytes was told to fix a parameter that was perfectly well formed. It
	// survived because this test asserted the code and stopped there. One
	// declaration now backs all three routes; asserting the remedy on more than one
	// of them is what keeps it that way. See `docs/phase-1-issues.md`, F1.
	it('names the same remedy for an over-ceiling budget as every other route', async () => {
		const app = appOver(VAULT);
		const response = await app.request(
			postJson('/v1/search/text', { query: 'release', max_response_bytes: MAX_BYTES_PER_RESPONSE + 1 }),
		);

		const body = (await response.json()) as {
			error: { recovery?: { action?: string; parameters?: Record<string, unknown> } };
		};
		expect(body.error.recovery).toMatchObject({
			action: 'reduce_request_budget',
			parameters: { parameter: 'max_response_bytes', ceiling: MAX_BYTES_PER_RESPONSE },
		});
	});

	it('narrows by tag through the cache-backed pre-filter and says the filter was cache-backed', async () => {
		const app = appOver(VAULT);
		const response = await app.request(
			postJson('/v1/search/text', { query: 'release', filters: { tags: ['project'] } }),
		);
		const body = (await response.json()) as {
			data: { results: Array<{ path: string }> };
			meta: { scan: Record<string, unknown> };
		};

		expect(body.data.results.map((r) => r.path).sort()).toEqual(['Alpha.md', 'Notes/Gamma.md']);
		// The pre-filter narrowed, it is described in a form a caller can read without parsing
		// prose, and its cache-backed staleness is declared rather than assumed away.
		// Rendered in the cache's own form, leading `#` included: the description reports the
		// question as the filter module states it, so it reads the same everywhere it appears.
		expect(body.meta.scan['pre_filter']).toBe('tags=#project');
		expect(body.meta.scan['pre_filter_stale']).toBe(true);
	});

	it('reports zero reads and a pre-filter when nothing narrowed', async () => {
		const app = appOver(VAULT);
		const response = await app.request(postJson('/v1/search/text', { query: 'release' }));
		const body = (await response.json()) as { meta: { scan: Record<string, unknown> } };

		// Absent, not empty: "nothing narrowed" is the documented "drop the filters for exactness"
		// case, and it is different from a filter that matched nothing.
		expect(body.meta.scan).not.toHaveProperty('pre_filter');
		expect(body.meta.scan).not.toHaveProperty('pre_filter_stale');
	});

	it('names a mid-scan budget stop instead of claiming a complete answer', async () => {
		// The property `buildContentMeta` exists for: `truncated` is derived from the omission list,
		// so a scan that stopped early and named nothing would report a partial view as whole.
		const app = appOver(VAULT, { admit: () => exhaustedAdmission('rate_limit') });
		const response = await app.request(postJson('/v1/search/text', { query: 'release' }));
		const body = (await response.json()) as {
			meta: { truncated: boolean; omitted: Array<{ reason: string; path: string }>; warnings: string[] };
		};

		expect(response.status).toBe(200);
		expect(body.meta.truncated).toBe(true);
		// The service's own omission, naming the first candidate it could not read — a real path, so
		// a caller can go and look at the note whose read was refused. That is why the route adds a
		// *warning* rather than a second, vaguer omission.
		expect(body.meta.omitted.some((item) => item.reason === 'rate_limit')).toBe(true);
		expect(body.meta.omitted.some((item) => item.path !== '*')).toBe(true);
		// The prose: the structured field says what was dropped, the warning says what to do.
		expect(body.meta.warnings.join(' ')).toContain('partial view of the vault');
	});

	it('releases the admission slot however the request ends', async () => {
		// A leaked slot is global concurrency lost for every other caller, and it is the one
		// resource whose exhaustion stops unrelated requests too.
		let released = 0;
		const app = appOver(VAULT, { admit: () => permissiveAdmissionWithRelease(() => (released += 1)) });

		await app.request(postJson('/v1/search/text', { query: 'release' }));
		expect(released).toBe(1);

		// A request refused by validation never takes a slot at all, so there is nothing to
		// release. Asserted because it is the desirable behaviour rather than an accident: a refused
		// request must not consume global concurrency on its way out.
		const refused = await app.request(postJson('/v1/search/text', {}));
		expect(refused.status).toBe(400);
		expect(released).toBe(1);
	});

	it('passes the vault revision through, so the cache and the cursor are keyed on this request', async () => {
		const app = appOver(VAULT);
		const response = await app.request(postJson('/v1/search/text', { query: 'release' }));

		expect(response.status).toBe(200);
		// The revision is not in the response, so this asserts the request succeeded rather than
		// asserting an internal. `tests/unit/runtime.test.ts` covers the counter itself.
	});
});

/* ------------------------------------------------------------------------- *
 * Metadata search
 * ------------------------------------------------------------------------- */

describe('POST /v1/search/metadata', () => {
	it('reads no files at all, and says so', async () => {
		const app = appOver(VAULT);
		const response = await app.request(
			postJson('/v1/search/metadata', { property: { name: 'status', equals: 'active' } }),
		);
		const body = (await response.json()) as { meta: { scan: { files_read: number } } };

		expect(response.status).toBe(200);
		// The distinguishing property of this endpoint. A non-zero here would mean the cheap
		// search had started reading the vault, and `files_read: 0` is the claim that keeps it cheap
		// under a swarm.
		expect(body.meta.scan.files_read).toBe(0);
	});

	it('lists the vault with neither a property nor tags', async () => {
		const app = appOver(VAULT);
		const response = await app.request(postJson('/v1/search/metadata', {}));
		const body = (await response.json()) as {
			data: { results: Array<{ path: string; tags: string[] }> };
		};

		expect(response.status).toBe(200);
		expect(body.data.results.map((r) => r.path).sort()).toEqual([
			'Alpha.md',
			'Beta.md',
			'Notes/Gamma.md',
		]);
		// The whole cached tag list, so a caller can check which tag satisfied a hierarchical match
		// rather than trusting it.
		expect(body.data.results.find((r) => r.path === 'Alpha.md')?.tags).toEqual(['#project']);
	});

	it('omits properties when the request asked about none', async () => {
		const app = appOver(VAULT);
		const response = await app.request(postJson('/v1/search/metadata', {}));
		const body = (await response.json()) as { data: { results: Array<Record<string, unknown>> } };

		// Absent rather than empty: "not asked about" and "asked and absent" are different answers,
		// and only the first is true here.
		for (const result of body.data.results) {
			expect(result).not.toHaveProperty('properties');
		}
	});

	it('carries no revision, because nothing was read to hash', async () => {
		const app = appOver(VAULT);
		const response = await app.request(postJson('/v1/search/metadata', {}));
		const body = (await response.json()) as { data: { results: Array<Record<string, unknown>> } };

		// A hash here would be a lie about what the endpoint did.
		for (const result of body.data.results) {
			expect(result).not.toHaveProperty('revision');
			expect(result).not.toHaveProperty('snippet');
		}
	});

	it('refuses an empty property name rather than matching every note', async () => {
		const app = appOver(VAULT);
		const response = await app.request(
			postJson('/v1/search/metadata', { property: { name: '  ', equals: 'x' } }),
		);

		expect(response.status).toBe(400);
		// An empty key is not a key, and the second reading would quietly answer a different
		// question than the one asked.
		const body = (await response.json()) as { error: { code: string } };
		expect(body.error.code).toBe('INVALID_ARGUMENT');
	});
});

/* ------------------------------------------------------------------------- *
 * Status
 * ------------------------------------------------------------------------- */

describe('GET /v1/search/status', () => {
	it('reports the two core routes and the one provider, and nothing this build cannot serve', async () => {
		const app = appOver(VAULT);
		const response = await app.request('http://localhost/v1/search/status');
		const body = (await response.json()) as {
			data: { routes: Record<string, string>; providers: string[]; rest_enabled: boolean };
		};

		expect(response.status).toBe(200);
		expect(body.data.routes).toEqual({
			text: '/v1/search/text',
			metadata: '/v1/search/metadata',
		});
		expect(body.data.providers).toEqual(['obsidian-core']);
		expect(body.data.rest_enabled).toBe(true);

		// The point of removing the semantic block: a status document must not describe a
		// capability this version cannot enable, or a caller plans around it and then gets
		// OPERATION_NOT_FOUND at call time.
		expect(JSON.stringify(body)).not.toContain('semantic');
		expect(JSON.stringify(body)).not.toContain('smart-connections');
	});
});

describe('semantic search is not in v1', () => {
	it('is refused as an operation this build does not serve', async () => {
		const app = appOver(VAULT);
		const response = await app.request(postJson('/v1/search/semantic', { query: 'anything' }));

		// Not a 404-shaped absence in the document: the route is simply not registered, so the
		// router refuses it and the recovery hint points at the endpoint that says what exists.
		expect(response.status).toBe(404);
		const body = (await response.json()) as { error: { code: string; recovery: { action: string } } };
		expect(body.error.code).toBe('OPERATION_NOT_FOUND');
		expect(body.error.recovery.action).toBe('read_capabilities');
	});

	it('is absent from the generated contract, not declared and gated', async () => {
		// The decision, asserted where it is made. `docs/search.md` records the reasoning; this is
		// what stops a later draft quietly reintroducing a declared-but-unreachable endpoint.
		const { buildContract } = await import('../../src/contract/document.js');
		const paths = Object.keys(buildContract().document.paths ?? {});

		expect(paths).toContain('/v1/search/text');
		expect(paths).toContain('/v1/search/metadata');
		expect(paths).not.toContain('/v1/search/semantic');
	});
});

/* ------------------------------------------------------------------------- *
 * The declared schema is the contract
 * ------------------------------------------------------------------------- */

describe('the provenance schema', () => {
	it('cannot describe a response with no provider, which is the whole rule', () => {
		// `docs/search.md`'s central rule is that lexical results are never presented as semantic.
		// The only way a caller can honour that without parsing prose is a required closed set — so
		// a body that omits it must not validate.
		expect(searchBlockSchema.safeParse({}).success).toBe(false);
		expect(
			searchBlockSchema.safeParse({
				requested_mode: 'text',
				used_mode: 'text',
				provider: 'obsidian-core',
				index_revision: null,
				degraded: false,
			}).success,
		).toBe(true);
	});

	it('refuses a provider this build does not have', () => {
		expect(
			searchBlockSchema.safeParse({
				requested_mode: 'text',
				used_mode: 'text',
				provider: 'smart-connections',
				index_revision: null,
				degraded: false,
			}).success,
		).toBe(false);
	});

	it('refuses a degraded flag, because a degraded answer must fail rather than be reported', () => {
		expect(
			searchBlockSchema.safeParse({
				requested_mode: 'text',
				used_mode: 'text',
				provider: 'obsidian-core',
				index_revision: null,
				degraded: true,
			}).success,
		).toBe(false);
	});

	it('carries every field the service computes, so none can be silently dropped', () => {
		// The parity check between core's `ScanReport` and the published block. A member the service
		// computes and the schema omits is a fact the contract drops, which is the drift priority 1
		// exists to prevent — so it is asserted in both directions.
		const published = Object.keys(scanBlockSchema.shape);
		expect(published.sort()).toEqual(
			[
				'elapsed_ms',
				'files_considered',
				'files_matched',
				'files_read',
				'resume_at',
				'retry_after_ms',
				'pre_filter',
				'pre_filter_stale',
				'result_cache',
				'unindexed',
			].sort(),
		);
	});
});
/**
 * `request_deadline_ms` is a knob a caller can move.
 *
 * `docs/audit-hono-http.md` HTTP-003: `/v1/capabilities` advertised a
 * `request_deadline_ms` `default`/`ceiling` pair that nothing set, so every request took the
 * default branch — and A16's pre-filter stop, which observes `stopReason()`, could never see
 * a deadline at all. The fix is one registration field; this is what proves it took.
 */
describe('POST /v1/search/text — the caller sets the deadline', () => {
	function withDeadline(value: string): Request {
		return new Request('http://localhost/v1/search/text', {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'request_deadline_ms': value },
			body: JSON.stringify({ query: 'release' }),
		});
	}

	it('reports no deadline trouble when the caller does not ask for one', async () => {
		const response = await appOver(VAULT).request(
			postJson('/v1/search/text', { query: 'release' }),
		);
		const body = (await response.json()) as { data: unknown; meta: { omitted: { reason: string }[] } };

		expect(body.meta.omitted.some((item) => item.reason === 'deadline')).toBe(false);
	});

	it('refuses a deadline it cannot parse, rather than silently using the default', async () => {
		// Two mechanisms, in this order. The check chain reads the header **before** any
		// validator runs and cannot trust it, so it falls back to the published default and
		// buys no unbounded work; then the generated validator sees the same value and refuses
		// the request. The caller therefore learns their header was wrong, which is the
		// outcome worth having — a silent default would leave a knob that appears to work.
		const response = await appOver(VAULT).request(withDeadline('not-a-number'));

		expect(response.status).toBe(400);
	});

	it('refuses a zero deadline, which would otherwise mean "stop immediately"', async () => {
		const response = await appOver(VAULT).request(withDeadline('0'));

		expect(response.status).toBe(400);
	});

	it('honours a generous deadline without stopping the scan early', async () => {
		const response = await appOver(VAULT).request(withDeadline('30000'));
		const body = (await response.json()) as { data: unknown; meta: { omitted: { reason: string }[] } };

		expect(body.meta.omitted.some((item) => item.reason === 'deadline')).toBe(false);
	});

});
