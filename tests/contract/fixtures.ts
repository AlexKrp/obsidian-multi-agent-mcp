/**
 * The shared fixtures for the route contract tests.
 *
 * ## Driven through the real app, not a stand-in
 *
 * Every test goes through `app.request(...)` on the app `createApp` builds, with the check
 * chain, the zod validators, and the error handler all in place. A handler called directly
 * would test the handler; `docs/internal/testing.md` asks for the *route* — method, path, status,
 * envelope, and refusal — and only the assembled app produces all five.
 *
 * ## The mock vault is composed and then proved unread
 *
 * `docs/internal/testing.md` requires route tests to run against the mock `App`, and
 * `task contract:lint` fails if no test imports it. Composing it is not the point; **measuring
 * that these three routes never touch it** is. A discovery, a liveness check, and a journal
 * read that quietly called `cachedRead` would be a real defect — it is what `meta.scan` and the
 * file-read budget are about, and a health check that reads the vault can fail for a reason
 * unrelated to the API's health. So `appWithMockVault` hands back the harness alongside the app
 * and the tests assert `reads.total` is still zero afterwards.
 *
 * ## Nothing here reads a clock
 *
 * `fixedEnvironment` supplies the clock, so `request_id`, `uptime_ms`, and every journal
 * timestamp is a value the test can state. A route whose output depended on wall time would be
 * untestable, and an untestable contract field is one nobody holds to.
 */

import { expect } from 'vitest';
import type { CachedMetadata } from 'obsidian';

import { createApp, type AppServices } from '../../src/adapters/http/app.js';
import { ApiError } from '../../src/types.js';
import { ChangeJournal } from '../../src/core/journal.js';
import { noResultCache } from '../../src/core/search/cache.js';
import { createFallbackMatcher } from '../../src/core/search/matcher.js';
import type { ScannedResult } from '../../src/core/search/scan.js';
import type { TextSearchItem } from '../../src/core/search/text.js';
import type { MetadataSearchItem } from '../../src/core/search/metadata.js';
import type { SearchRuntime } from '../../src/adapters/http/routes/search-runtime.js';
import { structureOf } from '../../src/integrations/obsidian-vault.js';
import type { VaultFile, VaultPorts, VaultReader } from '../../src/core/vault/ports.js';
import { linkSnapshot } from '../../src/core/vault/ports.js';
import { createMockApp, type MockApp, type MockFile } from '../mocks/obsidian.js';

/** A fixed instant, so nothing in a response depends on when the suite ran. */
export const FIXED_NOW_MS = 1_700_000_000_000;

/**
 * A clock the test moves by hand.
 *
 * Each `newRequestId` bumps the clock, so two requests in one test get different ids *and*
 * different `uptime_ms` readings — which is what makes "the second health check reports a
 * larger uptime than the first" assertable rather than coincidental.
 */
export function fixedEnvironment(startMs = FIXED_NOW_MS): NonNullable<AppServices['environment']> {
	const environment = {
		nowMs: startMs,
		now(): number {
			return environment.nowMs;
		},
		newRequestId(): string {
			environment.nowMs += 1;
			return `req_fixed_${environment.nowMs}`;
		},
	};
	return environment;
}

/** Every transport on, which is the only state in which a route is reachable at all. */
export const TRANSPORT_ON = { enabled: () => true };

/* ------------------------------------------------------------------------- *
 * The mock vault, as core's ports
 * ------------------------------------------------------------------------- */

/**
 * Project the harness's `MockFile` onto core's `VaultFile`.
 *
 * Hand-written rather than reusing `fileOf` from `src/integrations/obsidian-vault.ts` because
 * that takes a `TFile`, and the harness's files are `TFile` minus the `vault` back-reference —
 * `TFileFitsMockFile` proves one direction of that relation and not the other. Projecting here
 * keeps the production adapter's contract honest and lets the harness keep being the narrower
 * type it documents itself as.
 */
function vaultFileOf(file: MockFile): VaultFile {
	return {
		path: file.path,
		name: file.name,
		basename: file.basename,
		extension: file.extension,
		mtime: file.stat.mtime,
		size: file.stat.size,
		// The enclosing folder as a path, not as a projected chain — OBS-API-007. Nothing on
		// this read path reads it, and `tests/unit/vault-ports.test.ts` owns that claim.
		parent:
			file.parent === null
				? null
				: {
						path: file.parent.path,
						name: file.parent.name,
						parentPath: file.parent.parent === null ? null : file.parent.parent.path,
					},
	};
}

/**
 * Core's read ports over the mock vault.
 *
 * `structureOf` and `linkSnapshot` are reused from `src/integrations/` rather than
 * reimplemented: they are the projection from Obsidian's cache types to core's structural ones,
 * and a second copy in a test would be free to disagree with the one that ships.
 */
export function portsOver(app: MockApp): VaultPorts {
	const files: VaultReader = {
		getFile: (path) => {
			const file = app.vault.getFileByPath(path);
			return Promise.resolve(file === null ? null : vaultFileOf(file));
		},
		listMarkdownFiles: () => Promise.resolve(app.vault.getMarkdownFiles().map(vaultFileOf)),
		read: (path) => {
			const file = app.vault.getFileByPath(path);
			if (file === null) {
				// **The same typed refusal the real adapter raises**, not a bare `Error`.
				// `src/integrations/obsidian-vault.ts:278` documents this as `NOTE_NOT_FOUND`, and a
				// bare `Error` reduces to `INTERNAL_ERROR` — so before this was fixed, every test of
				// a missing note asserted the *test harness's* behaviour while production returned
				// 404. A harness that violates the port contract makes its tests less strict than
				// the system, which is the one thing a harness must not do.
				return Promise.reject(
					new ApiError('NOTE_NOT_FOUND', 'No note exists at that path in the vault.', {
						retryable: false,
						details: { path },
					}),
				);
			}
			// The snapshot carries its own stat, matching the adapter: `size` is the byte
			// length of the bytes actually returned, so a fixture whose declared size
			// disagrees still yields a response that is arithmetically consistent.
			return app.vault.cachedRead(file).then((content) => ({
				content,
				size: Buffer.byteLength(content, 'utf8'),
				mtime: file.stat.mtime,
			}));
		},
	};

	return {
		files,
		structure: {
			getStructure: (path) => {
				const file = app.vault.getFileByPath(path);
				if (file === null) {
					return Promise.resolve(null);
				}
				const cache: CachedMetadata | null = app.metadataCache.getFileCache(file);
				return Promise.resolve(cache === null ? null : structureOf(cache));
			},
			resolveLink: (linkpath) => {
				const file = app.metadataCache.getFirstLinkpathDest(linkpath, '');
				return Promise.resolve(file === null ? null : vaultFileOf(file));
			},
			linkSnapshot: () =>
				Promise.resolve(
					linkSnapshot(
						JSON.parse(JSON.stringify(app.metadataCache.resolvedLinks)) as Record<
							string,
							Record<string, number>
						>,
						JSON.parse(JSON.stringify(app.metadataCache.unresolvedLinks)) as Record<
							string,
							Record<string, number>
						>,
					),
				),
		},
	};
}

export interface MockVaultApp {
	readonly app: ReturnType<typeof createApp>;
	readonly mock: MockApp;
	readonly journal: ChangeJournal;
	readonly environment: NonNullable<AppServices['environment']>;
}

/**
 * The real app, composed over the mock vault.
 *
 * The journal and the clock are created here and passed in rather than left to the defaults,
 * so a test can inspect the journal directly and two tests cannot see each other's refusals.
 */
/**
 * An app over the mock vault, with a search runtime that never refuses.
 *
 * The runtime is composed here because **every vault-touching route needs one** — the two
 * `POST /v1/search/*` routes, `POST /v1/context`, and now the five note routes, which take
 * admission before any vault access (`docs/internal/audit-hono-http.md` HTTP-002). A route that requires a
 * seam the default fixture does not provide is a route whose tests each re-assemble the same
 * object, and a test harness is exactly the place where a copy is free to drift from the real
 * composition in `src/main.ts` — `links.test.ts` grew its own `createApp` call and had to be
 * given one too.
 *
 * Exported so a test with its own `createApp` composes this exact runtime rather than a copy of
 * it.
 *
 * `noResultCache()` rather than an LRU, so `meta.scan.result_cache` reads honestly as `miss` and a
 * test reading it is reading the service's accounting rather than a second run of the same query.
 * The LRU is exercised where it belongs, in `tests/unit/search-cache.test.ts`.
 *
 * The admission permits everything, so a test that needs a refusal passes its own `admit` through
 * `overrides` — `search.test.ts` does, for the mid-scan stop case.
 */
export function defaultSearchRuntime(): SearchRuntime {
	return {
		matcher: createFallbackMatcher(),
		textCache: noResultCache<ScannedResult<TextSearchItem>>(),
		metadataCache: noResultCache<ScannedResult<MetadataSearchItem>>(),
		pause: async () => undefined,
		admit: async () => ({
			charge: () => true,
			stopReason: () => null,
			rateLimitOmission: () => ({ reason: 'rate_limit' as const, retry_after_ms: 250 }),
			release: () => undefined,
		}),
	};
}

/** The vault, clock, and search services over a mock vault, for a test that builds its own app. */
export function mockVaultServices(fixture: Parameters<typeof createMockApp>[0] = {}): AppServices {
	return {
		vault: portsOver(createMockApp(fixture)),
		environment: fixedEnvironment(),
		pluginVersion: '0.0.0-test',
		search: defaultSearchRuntime(),
	};
}

export function appWithMockVault(
	fixture: Parameters<typeof createMockApp>[0] = {},
	overrides: AppServices = {},
): MockVaultApp {
	const mock = createMockApp(fixture);
	const journal = overrides.journal ?? new ChangeJournal();
	const environment = overrides.environment ?? fixedEnvironment();

	return {
		app: createApp({
			transport: TRANSPORT_ON,
			vault: portsOver(mock),
			journal,
			environment,
			pluginVersion: '0.0.0-test',
			search: defaultSearchRuntime(),
			// **Before `...overrides`, deliberately**, so a test can replace the admission with one
			// that refuses. After the spread, a test could not.
			...overrides,
		}),
		mock,
		journal,
		environment,
	};
}

/* ------------------------------------------------------------------------- *
 * Reading responses
 * ------------------------------------------------------------------------- */

/** The success envelope shape, as the tests read one. */
export interface ReadSuccess<T> {
	readonly ok: true;
	readonly data: T;
	readonly meta: {
		readonly request_id: string;
		readonly api_version: string;
		readonly warnings: readonly string[];
		readonly truncated?: boolean;
		readonly returned_bytes?: number;
		readonly budget?: {
			readonly requested_bytes: number;
			readonly returned_bytes: number;
			readonly requested_items: number;
			readonly returned_items: number;
		};
		readonly omitted?: readonly { readonly path: string; readonly reason: string }[];
		readonly next_cursor?: string;
	};
}

/** The failure envelope shape, as the tests read one. */
export interface ReadFailure {
	readonly ok: false;
	readonly error: {
		readonly code: string;
		readonly message: string;
		readonly retryable: boolean;
		readonly recovery: { readonly action: string; readonly tool?: string; readonly parameters?: Record<string, unknown> } | null;
	};
	readonly meta: { readonly request_id: string; readonly api_version: string; readonly warnings: readonly string[] };
}

/** Whether a parsed body is the failure envelope. A discriminant, not a cast. */
function isFailure(body: ReadSuccess<unknown> | ReadFailure): body is ReadFailure {
	return body.ok === false;
}

/**
 * Parse a response as the success envelope, and fail loudly otherwise.
 *
 * The assertion lives in the helper rather than at each call site because "the body is a
 * success envelope" is the precondition of every positive assertion in these files, and a test
 * that read `body.data.features` on a 503 would otherwise report "cannot read property of
 * undefined" instead of the status that actually went wrong.
 */
export async function readSuccess<T = Record<string, unknown>>(response: Response): Promise<ReadSuccess<T>> {
	return (await readSuccessWithSize<T>(response)).body;
}

/**
 * The same, plus the response's real byte length.
 *
 * `meta.returned_bytes` claims to be the size of the response the caller received
 * (`docs/internal/audit-repository.md` R-006), so a test that wants to check the claim has to measure the
 * response rather than compare the number to the ceiling it was asked for. Anything that
 * measures against `max_response_bytes` instead is asserting the old contract, where
 * `returned_bytes` was the sum of what the fitters charged and the envelope was free.
 *
 * Measured from the raw text rather than by re-serialising the parsed body, because
 * `JSON.stringify` of a parsed object is only the bytes that were sent if key order survived the
 * round trip — and a test that quietly disagreed with the server about ordering would fail for a
 * reason that has nothing to do with what it is testing.
 */
export async function readSuccessWithSize<T = Record<string, unknown>>(
	response: Response,
): Promise<{ readonly body: ReadSuccess<T>; readonly bytes: number }> {
	const text = await response.text();
	const body = JSON.parse(text) as ReadSuccess<T> | ReadFailure;
	expect(response.status, `expected 200, received ${text}`).toBe(200);
	if (isFailure(body)) {
		expect.unreachable(`expected a success envelope, received ${body.error.code}`);
	}
	expect(body.ok).toBe(true);
	return { body, bytes: new TextEncoder().encode(text).byteLength };
}

/** Parse a response as the failure envelope, and fail loudly otherwise. */
export async function readFailure(
	response: Response,
	expectedStatus: number,
	expectedCode: string,
): Promise<ReadFailure> {
	const body = (await response.json()) as ReadSuccess<unknown> | ReadFailure;
	expect(response.status, `expected ${String(expectedStatus)}, received ${JSON.stringify(body)}`).toBe(
		expectedStatus,
	);
	if (!isFailure(body)) {
		expect.unreachable(`expected ${expectedCode}, received a success envelope`);
	}
	expect(body.error.code).toBe(expectedCode);
	return body;
}