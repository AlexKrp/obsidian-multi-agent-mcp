/**
 * The generated contract, and the machinery that keeps it honest.
 *
 * Three things are proved here and they are not the same claim:
 *
 * 1. The document is a pure function of the registered routes — byte-identical
 *    across independent generations, and free of anything that varies per run.
 * 2. The artifact committed at `api/openapi.json` *is* that output, byte for
 *    byte, so the drift detector compares against the generator rather than
 *    against a second rendering of the same thing.
 * 3. The drift detector detects drift. A staleness check that has never failed is
 *    not evidence of anything, so the negative cases run against a deliberately
 *    stale document and a missing one, and the exit code is asserted.
 *
 * The runner is exercised as a child process rather than imported, because exit
 * codes and cleanup are the contract it offers and both only exist at the process
 * boundary.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
	CHECK_EXIT_CODES,
	SPEC_MODES,
	byteLength,
	check,
	describeDrift,
	formatCheckOutcome,
	formatWriteResult,
	write,
	type SpecFileSystem,
} from '../../src/contract/cli.js';
import {
	OPENAPI_TITLE,
	OPENAPI_VERSION,
	buildContract,
	buildOpenApiDocument,
	renderOpenApiDocument,
} from '../../src/contract/document.js';
import { API_VERSION } from '../../src/types.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const RUNNER = join(REPO_ROOT, 'tools', 'openapi-spec.mjs');

/** The path the npm scripts use, which is also the path a report should name. */
const ARTIFACT = 'api/openapi.json';

/**
 * A filesystem held in a Map, so the modes are tested with no disk at all. The
 * runner is still tested against the real committed file, so this does not mean
 * the comparison is never exercised on real bytes.
 */
function memoryFileSystem(initial: Readonly<Record<string, string>> = {}) {
	const files = new Map<string, string>(Object.entries(initial));
	const fs: SpecFileSystem & { readonly files: Map<string, string> } = {
		files,
		read: (path) => {
			const contents = files.get(path);
			return contents === undefined
				? Promise.reject(new Error(`read failed: ${path}`))
				: Promise.resolve(contents);
		},
		write: (path, contents) => {
			files.set(path, contents);
			return Promise.resolve();
		},
		exists: (path) => Promise.resolve(files.has(path)),
	};
	return fs;
}

/**
 * A committed document from before the current routes existed — the exact situation
 * `api:spec:check` exists to catch, reproduced rather than mocked, so the comparison is
 * tested against a real stale artifact rather than a stub.
 *
 * It is built by stripping the generated document's `paths` down to a single empty
 * operation rather than by naming a path the routes happen not to serve. Naming a path
 * stopped being a stale artifact the moment that path was registered: `/v1/health` was
 * chosen precisely because no route served it, and now one does. A fixture that quietly
 * became identical to the real document would make the test below assert the opposite of
 * what it claims, so the emptiness of `responses` is what carries the staleness.
 */
function staleArtifact(): string {
	return `${JSON.stringify(
		{
			...buildOpenApiDocument(),
			paths: { '/v1/health': { get: { responses: {} } } },
		},
		null,
		2,
	)}\n`;
}

/**
 * What a timestamp would have looked like in this artifact:
 *
 * ```json
 * {
 *   "openapi": "3.1.0",
 *   "info": { "title": "Agentic Obsidian API", "version": "v1" },
 *   "generated_at": "2026-10-03T14:22:07.481Z"
 * }
 * ```
 *
 * `info.version` is the API version, never a build stamp, and nothing else in the
 * document carries a time — so the artifact must contain no ISO-8601 instant at
 * all. One would make `api:spec:check` fail on every run for no reason, which is
 * a worse failure than a stale document because it trains everyone to ignore it.
 */
const INSTANT = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

/** A UUID, which is what a generated operation or schema id would look like. */
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

interface RunnerResult {
	readonly code: number;
	readonly stdout: string;
	readonly stderr: string;
}

const EXIT_UNKNOWN = 1;

function runRunner(args: readonly string[]): Promise<RunnerResult> {
	return new Promise((settle) => {
		execFile(
			process.execPath,
			[RUNNER, ...args],
			{ cwd: REPO_ROOT },
			(error, stdout, stderr) => {
				settle({
					code: error === null ? 0 : typeof error.code === 'number' ? error.code : EXIT_UNKNOWN,
					stdout,
					stderr,
				});
			},
		);
	});
}

/**
 * Temporary entries that appeared during a run and mention the spec.
 *
 * Subtracted against what was already there so an unrelated concurrent process
 * cannot fail this. A leftover from an *earlier* crashed run is not subtracted
 * away on purpose: it is a real artifact of this tool and it should be reported.
 */
async function newSpecTempEntries(before: ReadonlySet<string>): Promise<string[]> {
	const entries = await readdir(tmpdir());
	return entries.filter((entry) => !before.has(entry) && /openapi/i.test(entry)).sort();
}

/** Deliberately does not contain "openapi", so this suite's own files are not mistaken for leftovers. */
const TEST_PREFIX = 'agentic-obsidian-contract-test-';

describe('the generated document', () => {
	it('declares OpenAPI 3.1 and takes its version from the code, not a literal', () => {
		const document = buildOpenApiDocument();

		expect(document.openapi).toBe(OPENAPI_VERSION);
		expect(document.openapi).toBe('3.1.0');
		expect(document.info.title).toBe(OPENAPI_TITLE);
		// The assertion that matters: the published version is the one `src/types.ts`
		// declares, so the document cannot claim a version the code does not speak.
		expect(document.info.version).toBe(API_VERSION);
	});

	it('describes every operation the app registers, and no others', () => {
		// This started as "declares no path, so the first real route is what proves the
		// pipeline", which was the right assertion while there were no routes. Now that
		// there are, the property it was standing in for is the one that still matters and
		// is still not guaranteed: a route added through `app.get(...)` is served, reachable,
		// and invisible to every agent. Check 1 of `task contract:check` enforces it against
		// the *committed* artifact; this asserts it against the generated document directly,
		// so a regression is visible without running the gate.
		//
		// `buildContract` is used rather than two separate builds because comparing the
		// document from one app against the routes of another is not the check it claims to
		// be. See `src/contract/document.ts`.
		const { document, routes } = buildContract();
		const documented = new Set<string>();

		for (const [path, item] of Object.entries(document.paths ?? {})) {
			for (const method of Object.keys(item)) {
				documented.add(`${method.toUpperCase()} ${path}`);
			}
		}

		// `ALL` entries are excluded because they are **middleware, not operations**. Hono records
		// `app.use(...)` as `ALL <path>`, there is no OpenAPI method for it, and `auditRouteSchemas`
		// exempts them for exactly that reason — `guardRequestBody` is one, and it has to be
		// app-level to bound a body before the per-route validator buffers it. Comparing the raw
		// tables instead would assert that this API can never register middleware, which is a
		// constraint nobody chose and one that would push the body cap into a handler, where it
		// bounds nothing.
		const operations = routes.filter((route) => route.method !== 'ALL');

		expect(operations.map((route) => `${route.method} ${route.path}`).sort()).toEqual(
			[...documented].sort(),
		);
		expect(routes.length).toBeGreaterThan(0);
	});

	it('is byte-identical across two independent generations', () => {
		const first = buildOpenApiDocument();
		const second = buildOpenApiDocument();
		const firstBytes = Buffer.from(renderOpenApiDocument(first), 'utf8');
		const secondBytes = Buffer.from(renderOpenApiDocument(second), 'utf8');

		expect(firstBytes.equals(secondBytes)).toBe(true);
		expect(renderOpenApiDocument(second)).toBe(renderOpenApiDocument(first));
		expect(byteLength(renderOpenApiDocument(second))).toBe(firstBytes.byteLength);
	});

	it('carries no instant and no generated id', () => {
		const rendered = renderOpenApiDocument(buildOpenApiDocument());

		expect(INSTANT.test(rendered)).toBe(false);
		expect(UUID.test(rendered)).toBe(false);
	});

	it('is rendered with a trailing newline, as committed', () => {
		const rendered = renderOpenApiDocument(buildOpenApiDocument());

		expect(rendered.endsWith('}\n')).toBe(true);
		expect(rendered.endsWith('\n\n')).toBe(false);
	});
});

describe('the committed artifact', () => {
	it('is exactly what the generator produces, byte for byte', async () => {
		const committed = await readFile(join(REPO_ROOT, ARTIFACT), 'utf8');

		expect(Buffer.from(committed, 'utf8').equals(Buffer.from(renderOpenApiDocument(buildOpenApiDocument()), 'utf8'))).toBe(
			true,
		);
	});

	it('is reproduced across a fresh process by the runner', async () => {
		const result = await runRunner(['check', ARTIFACT]);

		expect(result.code).toBe(0);
		expect(result.stdout).toContain(`${ARTIFACT} is current`);
		expect(result.stderr).toBe('');
	}, 60_000);
});

describe('the modes', () => {
	it('writes the rendered document and reports its size in bytes', async () => {
		const fs = memoryFileSystem();

		const result = await write(ARTIFACT, fs);

		expect(fs.files.get(ARTIFACT)).toBe(renderOpenApiDocument(buildOpenApiDocument()));
		expect(result.bytes).toBe(byteLength(renderOpenApiDocument(buildOpenApiDocument())));
		expect(formatWriteResult(result)).toBe(`wrote ${ARTIFACT} (${result.bytes} bytes)`);
	});

	it('reports the artifact as current immediately after a write', async () => {
		const fs = memoryFileSystem();

		await write(ARTIFACT, fs);

		expect(await check(ARTIFACT, fs)).toEqual({ status: 'current' });
	});

	it('reports the committed artifact as current', async () => {
		const committed = await readFile(join(REPO_ROOT, ARTIFACT), 'utf8');
		const fs = memoryFileSystem({ [ARTIFACT]: committed });

		expect(await check(ARTIFACT, fs)).toEqual({ status: 'current' });
	});

	it('reports a document that predates a route as stale, and names where it diverged', async () => {
		const fs = memoryFileSystem({ [ARTIFACT]: staleArtifact() });

		const result = await check(ARTIFACT, fs);

		expect(result.status).toBe('stale');
		if (result.status !== 'stale') {
			expect.unreachable('expected a stale document');
		}
		expect(result.detail).toMatch(/^line \d+/);
		expect(result.detail).toContain('generated:');
		expect(result.detail).toContain('committed:');
		// The locator points into `paths`, because that is where a route appearing or
		// disappearing shows up. It names the two differing lines rather than the
		// enclosing `"paths"` key, so the assertion is on a path key appearing in the
		// excerpt — which is what the locator actually promises.
		expect(result.detail).toMatch(/"\/v1\//);
		expect(formatCheckOutcome(ARTIFACT, result)).toContain('is stale');
	});

	it('distinguishes a missing artifact from a stale one, because the remedies differ', async () => {
		const result = await check(ARTIFACT, memoryFileSystem());

		expect(result).toEqual({ status: 'missing' });
		expect(formatCheckOutcome(ARTIFACT, result)).toContain('run api:spec to generate it');
	});

	it('fails the trailing newline as drift rather than passing it', async () => {
		const fs = memoryFileSystem({
			[ARTIFACT]: renderOpenApiDocument(buildOpenApiDocument()).replace(/\n$/, ''),
		});

		const result = await check(ARTIFACT, fs);

		expect(result.status).toBe('stale');
	});

	it('treats only a current document as success', () => {
		expect(CHECK_EXIT_CODES.current).toBe(0);
		expect(CHECK_EXIT_CODES.stale).toBe(1);
		expect(CHECK_EXIT_CODES.missing).toBe(1);
	});

	it('publishes every mode it has, including the auditor', () => {
		expect([...SPEC_MODES]).toEqual(['write', 'check', 'contract']);
	});
});

describe('the drift report', () => {
	it('locates the first differing line', () => {
		expect(describeDrift('a\nb\nc\n', 'a\nB\nc\n')).toBe('line 2\ngenerated: b\ncommitted: B');
	});

	it('locates the boundary when one document ends before the other', () => {
		expect(describeDrift('a\nb\n', 'a\nb')).toBe('line 3\ngenerated: (empty line)\ncommitted: (document ends here)');
	});

	it('truncates a long line rather than quoting it whole', () => {
		const long = 'x'.repeat(400);
		const detail = describeDrift(`${long}\n`, `y\n`);

		expect(detail).toContain('generated: x');
		expect(detail).toContain('\u2026');
		expect(detail).not.toContain(long);
	});
});

describe('the runner', () => {
	it('exits non-zero on a corrupted document, and says where it diverged', async () => {
		const workspace = await mkdtemp(join(tmpdir(), TEST_PREFIX));

		try {
			const corrupted = join(workspace, 'openapi.json');
			await writeFile(corrupted, staleArtifact(), 'utf8');

			const result = await runRunner(['check', corrupted]);

			expect(result.code).toBe(1);
			expect(result.stdout).toBe('');
			expect(result.stderr).toContain(`${corrupted} is stale`);
			expect(result.stderr).toContain('run api:spec and commit the result');
			expect(result.stderr).toMatch(/line \d+/);
		} finally {
			await rm(workspace, { recursive: true, force: true });
		}
	}, 60_000);

	it('exits non-zero on a document that was never generated', async () => {
		const workspace = await mkdtemp(join(tmpdir(), TEST_PREFIX));

		try {
			const result = await runRunner(['check', join(workspace, 'never-written.json')]);

			expect(result.code).toBe(1);
			expect(result.stderr).toContain('is missing');
		} finally {
			await rm(workspace, { recursive: true, force: true });
		}
	}, 60_000);

	it('rejects a mode it does not have, rather than writing something', async () => {
		// `publish` is deliberately not a mode: the auditor is `contract`, and a mode
		// that is one keystroke away from a real one is the one worth refusing.
		const result = await runRunner(['publish', ARTIFACT]);

		expect(result.code).toBe(2);
		expect(result.stderr).toContain("unknown mode 'publish'");
		expect(result.stderr).toContain('expected write or check or contract');
	});

	it('reports a usage error when a mode or path is missing', async () => {
		const result = await runRunner(['check']);

		expect(result.code).toBe(2);
		expect(result.stderr).toContain('usage: <openapi-spec> <write|check|contract> <path>');
		expect(result.stdout).toBe('');
	});

	it('leaves no temporary workspace behind, whichever way the run ends', async () => {
		const before = new Set(await readdir(tmpdir()));

		const current = await runRunner(['check', ARTIFACT]);
		expect(current.code).toBe(0);
		expect(await newSpecTempEntries(before)).toEqual([]);

		const workspace = await mkdtemp(join(tmpdir(), TEST_PREFIX));
		try {
			const corrupted = join(workspace, 'openapi.json');
			await writeFile(corrupted, staleArtifact(), 'utf8');

			const stale = await runRunner(['check', corrupted]);
			expect(stale.code).toBe(1);
		} finally {
			await rm(workspace, { recursive: true, force: true });
		}

		expect(await newSpecTempEntries(before)).toEqual([]);
	}, 90_000);
});