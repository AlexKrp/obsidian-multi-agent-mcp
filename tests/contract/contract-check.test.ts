/**
 * The contract auditor, and the machinery that keeps it honest.
 *
 * `task contract:check` is the gate that makes priority 1 of this repository true
 * rather than aspirational: the contract is the product, and a rule nobody checks
 * is a preference. That makes this suite different in kind from the rest of the
 * suite. A feature test asks "does it work"; a gate test asks "does it fail".
 *
 * So most of what follows is negative, and every negative case names the input
 * that triggers it and the line it produces:
 *
 * - a route registered without a schema → check 1 fails, naming method and path
 * - a committed artifact with an extra path → check 2 fails
 * - a baseline path the new document lacks → `removed_path`
 * - an optional field that became required → `added_required_field`
 * - a response field that disappeared → `removed_field`
 * - a changed `info.version` → check 3 **skips**, and says so by name
 * - a schema declaring an unknown error code → check 4 fails, naming the code
 * - a route declaring a scope outside the canonical list → check 5 fails, naming it
 * - no baseline at all → passes, loudly, without crashing
 *
 * The fixtures are synthetic documents, built here rather than captured from the
 * generator. The generated document currently declares `paths: {}`, so a fixture
 * that leaned on it could only ever prove the empty case; a synthetic document is
 * also the only way to hold two documents *at once*, which is what a breaking
 * change is. One test at the end runs the real artifact through the real runner,
 * including `git`, so the fixtures are not the only evidence.
 *
 * Two properties are asserted alongside the cases, because a gate that is right
 * once and wrong on Tuesday is worse than no gate:
 *
 * - **Purity.** The same two documents in, the same report out, twice. Nothing in
 *   a comparison may depend on iteration order, the clock, or anything else that
 *   differs between the run under test and the run in the pre-commit hook.
 * - **Silence where nothing changed.** A gate that fails on an added optional
 *   field, an unchanged required field, or a reordered union is a gate people
 *   disable, and every one of those false alarms is asserted absent here.
 */

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
	auditContract,
	auditErrorCodes,
	auditRouteSchemas,
	auditScopes,
	classifyBaselineFailure,
	compareBaseline,
	documentedOperations,
	formatAuditReport,
	noBaselineNote,
	parseDocument,
	versionChangeNote,
	type AuditInput,
	type AuditReport,
	type JsonObject,
} from '../../src/contract/audit.js';
import {
	CONTRACT_EXIT_CODES,
	contract,
	toggleScopes,
	write,
	type SpecFileSystem,
} from '../../src/contract/cli.js';
import type { RegisteredRoute } from '../../src/contract/document.js';
import { SCOPES, scopeExtension } from '../../src/core/auth/scopes.js';
import { FEATURE_TOGGLES } from '../../src/toggles.js';
import { ERROR_CODES } from '../../src/types.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const RUNNER = join(REPO_ROOT, 'tools', 'openapi-spec.mjs');

/** The path the npm scripts use, which is also the path a report should name. */
const ARTIFACT = 'api/openapi.json';

/* -------------------------------------------------------------------------- *
 * Fixtures
 * -------------------------------------------------------------------------- */

/**
 * A synthetic document, parsed exactly as the auditor parses a real one.
 *
 * Through `parseDocument` rather than a cast so a fixture cannot smuggle in a
 * shape the auditor would never meet: if the fixture is not valid JSON the test
 * fails here, with the parse error, instead of proving something about a document
 * that could never exist.
 */
function documentFrom(value: unknown, label = 'the fixture'): JsonObject {
	return parseDocument(JSON.stringify(value), label);
}

/** The document this build actually generates, minus whatever a fixture replaces. */
function shell(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		openapi: '3.1.0',
		info: { title: 'Multi-Agent MCP', version: 'v1' },
		components: { schemas: {}, parameters: {} },
		paths: {},
		webhooks: {},
		...overrides,
	};
}

type Schema = Record<string, unknown>;

/** An object schema with an explicit `required` list, including an empty one. */
function object(properties: Record<string, Schema>, required: readonly string[] = []): Schema {
	return { type: 'object', properties, required: [...required] };
}

const STRING: Schema = { type: 'string' };
const BOOLEAN: Schema = { type: 'boolean' };
const NUMBER: Schema = { type: 'integer' };

/** An operation that answers with `body`, optionally carrying `extra` keys such as `x-scopes`. */
function respondsWith(body: Schema, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		...extra,
		responses: { '200': { content: { 'application/json': { schema: body } } } },
	};
}

/** An operation that takes `body` as its `application/json` request body. */
function accepts(body: Schema, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		...extra,
		requestBody: { content: { 'application/json': { schema: body } } },
		responses: { '200': { content: { 'application/json': { schema: object({}) } } } },
	};
}

/** The routes `RegisteredRoute[]` for a set of documented operations. */
function routes(...operations: readonly string[]): readonly RegisteredRoute[] {
	return operations.map((operation) => {
		const [method, path] = operation.split(' ');
		return { method: method ?? '', path: path ?? '' };
	});
}

/** `auditContract` with every input defaulted, so a case states only what it is about. */
function audit(overrides: Partial<AuditInput> = {}): AuditReport {
	return auditContract({
		artifactPath: ARTIFACT,
		routes: [],
		document: documentFrom(shell()),
		baseline: null,
		staleness: { status: 'current' },
		knownErrorCodes: ERROR_CODES,
		toggleScopes: toggleScopes(),
		canonicalScopes: SCOPES,
		...overrides,
	});
}

/** The codes in a report, which is what a caller branches on rather than prose. */
function codes(report: AuditReport): readonly string[] {
	return report.findings.map((finding) => finding.code);
}

/** Every line of the rendered report, so a message can be asserted whole. */
function lines(report: AuditReport): readonly string[] {
	return formatAuditReport(report).split('\n');
}

/** A filesystem held in a Map, so the mode that needs one needs no disk. */
function memoryFileSystem(initial: Readonly<Record<string, string>> = {}) {
	const files = new Map<string, string>(Object.entries(initial));
	const fs: SpecFileSystem = {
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

/** A `readBaseline` that answers with a document, or with no baseline at all. */
function baselineOf(value: JsonObject | null) {
	return (): Promise<{ status: 'absent'; reason: string } | { status: 'found'; text: string }> =>
		Promise.resolve(
			value === null
				? { status: 'absent' as const, reason: 'the fixture has no baseline' }
				: { status: 'found' as const, text: JSON.stringify(value, null, 2) },
		);
}

/* -------------------------------------------------------------------------- *
 * Check 1 — every registered route has a schema
 * -------------------------------------------------------------------------- */

describe('check 1: every registered route has a schema', () => {
	const documented = documentFrom(
		shell({ paths: { '/v1/health': { get: respondsWith(object({ ok: BOOLEAN }, ['ok'])) } } }),
	);

	it('passes when every registered route has an operation', () => {
		const report = audit({ routes: routes('GET /v1/health'), document: documented });

		expect(codes(report)).toEqual([]);
		expect(report.status).toBe('pass');
	});

	it('fails for a route registered without a schema, naming the method and path', () => {
		const report = audit({
			routes: routes('GET /v1/health', 'GET /v1/undocumented'),
			document: documented,
		});

		expect(report.status).toBe('fail');
		expect(codes(report)).toEqual(['missing_schema']);
		expect(report.findings[0]?.check).toBe('routes');
		expect(report.findings[0]?.detail).toContain('GET /v1/undocumented');
		expect(report.findings[0]?.detail).toContain('has no operation in the generated document');
		// The route that *is* documented must not appear in the report.
		expect(report.findings[0]?.detail).not.toContain('/v1/health ');
	});

	it('treats the method and the path as one unit, so a lost POST is reported', () => {
		// `/v1/note` still exists as a GET. A path that lost its POST is an operation
		// nobody can call any more, which is a breaking change nothing else catches.
		const document = documentFrom(
			shell({
				paths: { '/v1/note': { get: respondsWith(object({})) } },
			}),
		);

		const findings = auditRouteSchemas(routes('POST /v1/note', 'GET /v1/note'), document);

		expect(findings).toHaveLength(1);
		expect(findings[0]?.detail).toContain('POST /v1/note');
	});

	it('reads the method from the app the way Hono records it', () => {
		// Hono's own table is uppercase and the document's keys are lowercase. The
		// comparison happens in upper case on both sides, or every route would be
		// reported missing the moment one was added.
		const document = documentFrom(shell({ paths: { '/v1/health': { get: respondsWith(object({})) } } }));

		expect([...documentedOperations(document)]).toEqual(['GET /v1/health']);
		expect(auditRouteSchemas(routes('get /v1/health'), document)).toEqual([]);
	});

	it('is not fooled by a path item that is not an operation', () => {
		// A `parameters` key on a path item is not a method, and a path item with no
		// operations is not a route.
		const document = documentFrom(
			shell({ paths: { '/v1/note': { parameters: [], get: respondsWith(object({})) } } }),
		);

		expect([...documentedOperations(document)]).toEqual(['GET /v1/note']);
	});
});

/* -------------------------------------------------------------------------- *
 * Check 2 — the committed artifact is current
 * -------------------------------------------------------------------------- */

/**
 * Insert a path the routes do not generate, into whatever `paths` object the
 * generated document happens to have.
 *
 * Keyed off `"paths": {` rather than a whole-object literal, because the document
 * stopped having an empty `paths` when the first route shipped. Replacing a fixed
 * string would have silently become a no-op at that point — a mutation fixture that
 * stops mutating passes the test it was written to make fail, which is worse than no
 * fixture at all.
 */
function withExtraPath(generated: string): string {
	const inserted = generated.replace(
		'"paths": {',
		'"paths": {\n    "/v1/extra": { "get": { "responses": {} } },',
	);
	// A silent no-op would make the two cases below assert the opposite of what they
	// claim, so the mutation is proved rather than assumed.
	expect(inserted).not.toBe(generated);
	expect(inserted).toContain('"/v1/extra"');
	return inserted;
}

describe('check 2: the committed artifact matches the routes', () => {
	/**
	 * The mode's own wiring, over an in-memory artifact.
	 *
	 * The comparison itself is T3's `check`, reused rather than reimplemented, so
	 * this asserts the auditor *reports* its verdict rather than that bytes are
	 * compared twice.
	 */
	async function auditArtifact(contents: Readonly<Record<string, string>>) {
		return contract({
			artifactPath: ARTIFACT,
			fs: memoryFileSystem(contents),
			readBaseline: baselineOf(null),
			// The synthetic lists keep these cases about staleness: the real registry
			// scopes and error codes are asserted separately, against the real lists.
			toggleScopes: [],
			canonicalScopes: SCOPES,
		});
	}

	it('fails when the committed artifact has a path the routes do not generate', async () => {
		const extra = withExtraPath(await generatedArtifact());

		const report = await auditArtifact({ [ARTIFACT]: extra });

		expect(report.status).toBe('fail');
		expect(codes(report)).toEqual(['stale_document']);
		expect(formatAuditReport(report)).toContain('run api:spec and commit the result');
		// The drift locator comes from the single implementation of the comparison,
		// so the report says which line diverged rather than only that it did.
		expect(formatAuditReport(report)).toMatch(/line \d+/);
	});

	it('fails when the committed artifact is missing, and says how to make it', async () => {
		const report = await auditArtifact({});

		expect(codes(report)).toEqual(['missing_document']);
		expect(formatAuditReport(report)).toContain('run api:spec to generate it');
	});

	it('passes when the committed artifact is exactly what the routes generate', async () => {
		const report = await auditArtifact({ [ARTIFACT]: await generatedArtifact() });

		expect(codes(report)).toEqual([]);
		expect(report.status).toBe('pass');
	});

	it('still runs the other checks when the artifact is stale', async () => {
		// A gate that stops at the first problem makes fixing it a game of
		// whack-a-mole, and the checks are independent.
		const stale = withExtraPath(await generatedArtifact());

		const report = await contract({
			artifactPath: ARTIFACT,
			fs: memoryFileSystem({ [ARTIFACT]: stale }),
			readBaseline: baselineOf(null),
			// A schema declaring a code the registry does not have, which is not
			// possible in the generated document — so it is supplied below instead.
			knownErrorCodes: ERROR_CODES,
			canonicalScopes: SCOPES,
		});

		expect(codes(report)).toContain('stale_document');
		expect(report.checks.map((outcome) => outcome.check)).toEqual([
			'routes',
			'staleness',
			'breaking',
			'error_codes',
			'scopes',
		]);
	});

	it('treats only a passing report as success', () => {
		expect(CONTRACT_EXIT_CODES.pass).toBe(0);
		expect(CONTRACT_EXIT_CODES.fail).toBe(1);
	});
});

/**
 * The bytes the routes generate, obtained through the write path the runner uses.
 *
 * Read back rather than string-built, so a fixture cannot drift from what the
 * generator actually emits and quietly stop being a staleness fixture.
 */
async function generatedArtifact(): Promise<string> {
	const fs = memoryFileSystem();
	await write(ARTIFACT, fs);
	return fs.read(ARTIFACT);
}

/* -------------------------------------------------------------------------- *
 * Check 3 — no breaking change against the baseline
 * -------------------------------------------------------------------------- */

describe('check 3: no breaking change against the baseline at HEAD', () => {
	/** A document with one GET and one POST, so both directions are covered. */
	function pair(getResponse: Schema, postRequest: Schema): JsonObject {
		return documentFrom(
			shell({
				paths: {
					'/v1/note': { get: respondsWith(getResponse) },
					'/v1/note/write': { post: accepts(postRequest) },
				},
			}),
		);
	}

	it('passes when nothing changed', () => {
		const document = pair(object({ ok: BOOLEAN }, ['ok']), object({ path: STRING }, ['path']));

		const comparison = compareBaseline(document, document);

		expect(comparison.status).toBe('compatible');
		expect(comparison.findings).toEqual([]);
	});

	it('fails as removed_path when the baseline serves a path the document does not', () => {
		const baseline = pair(object({ ok: BOOLEAN }, ['ok']), object({ path: STRING }, ['path']));
		const document = documentFrom(
			shell({ paths: { '/v1/note': { get: respondsWith(object({ ok: BOOLEAN }, ['ok'])) } } }),
		);

		const comparison = compareBaseline(baseline, document);

		expect(comparison.status).toBe('breaking');
		expect(comparison.findings).toHaveLength(1);
		expect(comparison.findings[0]?.code).toBe('removed_path');
		expect(comparison.findings[0]?.detail).toContain('POST /v1/note/write');
		expect(comparison.findings[0]?.detail).toContain('baseline at HEAD');
	});

	it('fails as added_required_field when an optional field became required', () => {
		const baseline = pair(object({ ok: BOOLEAN }, ['ok']), object({ path: STRING }));
		const document = pair(object({ ok: BOOLEAN }, ['ok']), object({ path: STRING }, ['path']));

		const comparison = compareBaseline(baseline, document);

		expect(comparison.status).toBe('breaking');
		expect(comparison.findings).toHaveLength(1);
		expect(comparison.findings[0]?.code).toBe('added_required_field');
		expect(comparison.findings[0]?.detail).toContain('requires path');
		expect(comparison.findings[0]?.detail).toContain('POST /v1/note/write');
	});

	it('fails as added_required_field for a field the baseline never declared', () => {
		const baseline = pair(object({ ok: BOOLEAN }, ['ok']), object({}));
		const document = pair(
			object({ ok: BOOLEAN }, ['ok']),
			object({ expected_revision: STRING }, ['expected_revision']),
		);

		const comparison = compareBaseline(baseline, document);

		expect(comparison.findings.map((finding) => finding.code)).toEqual(['added_required_field']);
		expect(comparison.findings[0]?.detail).toContain('expected_revision');
	});

	it('passes when a required field arrives on a location the baseline never had', () => {
		// **The additive case, and the one the first search commit tripped.** A brand-new endpoint
		// requires a `query`, and there is no prior caller that could have been omitting it. Reading
		// "absent from the baseline" as "was optional" made the gate reject the repository's first
		// genuinely additive change — and a gate that refuses every new endpoint is a gate agents
		// learn to bypass, which is worse than no gate.
		const baseline = documentFrom(shell({ paths: { '/v1/note': { get: respondsWith(object({ ok: BOOLEAN }, ['ok'])) } } }));
		const document = documentFrom(
			shell({
				paths: {
					'/v1/note': { get: respondsWith(object({ ok: BOOLEAN }, ['ok'])) },
					'/v1/search/text': { post: accepts(object({ query: STRING }, ['query'])) },
				},
			}),
		);

		const comparison = compareBaseline(baseline, document);

		expect(comparison.status).toBe('compatible');
		expect(comparison.findings).toEqual([]);
	});

	it('passes when a new component schema requires a field it did not exist to omit', () => {
		// The same fact through a `$ref`. This is the shape that actually failed: adding a route
		// pulls in new components, and a required field on a *new* component is still additive,
		// because nothing at HEAD referenced it.
		const baseline = documentFrom(
			shell({
				paths: { '/v1/note': { get: respondsWith(object({ ok: BOOLEAN }, ['ok'])) } },
				components: { schemas: { NoteRead: object({ path: STRING }, ['path']) } },
			}),
		);
		const document = documentFrom(
			shell({
				paths: {
					'/v1/note': { get: respondsWith(object({ ok: BOOLEAN }, ['ok'])) },
					'/v1/search/text': { post: accepts({ $ref: '#/components/schemas/SearchTextRequest' }) },
				},
				components: {
					schemas: {
						NoteRead: object({ path: STRING }, ['path']),
						SearchTextRequest: object({ query: STRING }, ['query']),
					},
				},
			}),
		);

		const comparison = compareBaseline(baseline, document);

		expect(comparison.status).toBe('compatible');
		expect(comparison.findings).toEqual([]);
	});

	it('fails as removed_field when a response stops declaring a field', () => {
		const baseline = pair(object({ ok: BOOLEAN, status: STRING }, ['ok']), object({ path: STRING }, ['path']));
		const document = pair(object({ ok: BOOLEAN }, ['ok']), object({ path: STRING }, ['path']));

		const comparison = compareBaseline(baseline, document);

		expect(comparison.status).toBe('breaking');
		expect(comparison.findings).toHaveLength(1);
		expect(comparison.findings[0]?.code).toBe('removed_field');
		expect(comparison.findings[0]?.detail).toContain('GET /v1/note');
		expect(comparison.findings[0]?.detail).toContain('status');
	});

	it('follows a $ref, so a component losing a field is a removed response field', () => {
		// The component is where the fields live, so the component is where the
		// finding belongs. A comparison that stopped at the `$ref` would see nothing.
		const baseline = documentFrom(
			shell({
				components: { schemas: { NoteRead: object({ path: STRING, revision: STRING }, ['path']) } },
				paths: {
					'/v1/note': {
						get: respondsWith({ $ref: '#/components/schemas/NoteRead' }),
					},
				},
			}),
		);
		const document = documentFrom(
			shell({
				components: { schemas: { NoteRead: object({ path: STRING }, ['path']) } },
				paths: {
					'/v1/note': {
						get: respondsWith({ $ref: '#/components/schemas/NoteRead' }),
					},
				},
			}),
		);

		const comparison = compareBaseline(baseline, document);

		expect(comparison.findings).toHaveLength(1);
		expect(comparison.findings[0]?.code).toBe('removed_field');
		expect(comparison.findings[0]?.detail).toContain('#/components/schemas/NoteRead');
		expect(comparison.findings[0]?.detail).toContain('revision');
	});

	it('holds one component to both rules when it is used as a request and a response', () => {
		// The same schema read as a response must lose nothing, and the same schema
		// read as a request must gain no requirement. Guessing the direction from a
		// schema's name would get one of these two wrong.
		const baseline = documentFrom(
			shell({
				components: { schemas: { Body: object({ path: STRING, status: STRING }, []) } },
				paths: {
					'/v1/note': { get: respondsWith({ $ref: '#/components/schemas/Body' }) },
					'/v1/note/write': { post: accepts({ $ref: '#/components/schemas/Body' }) },
				},
			}),
		);
		const document = documentFrom(
			shell({
				components: { schemas: { Body: object({ path: STRING, revision: STRING }, ['revision']) } },
				paths: {
					'/v1/note': { get: respondsWith({ $ref: '#/components/schemas/Body' }) },
					'/v1/note/write': { post: accepts({ $ref: '#/components/schemas/Body' }) },
				},
			}),
		);

		const comparison = compareBaseline(baseline, document);

		const reported = comparison.findings.map((finding) => finding.code);
		expect(reported.sort()).toEqual(['added_required_field', 'removed_field']);
		expect(comparison.findings.find((f) => f.code === 'removed_field')?.detail).toContain('status');
		expect(comparison.findings.find((f) => f.code === 'added_required_field')?.detail).toContain(
			'revision',
		);
	});

	it('stays quiet where nothing changed: an optional field added, a requirement kept', () => {
		const baseline = pair(object({ ok: BOOLEAN }, ['ok']), object({ path: STRING }, ['path']));
		const document = pair(
			object({ ok: BOOLEAN, warning: STRING }, ['ok']),
			object({ path: STRING, idempotency_key: STRING }, ['path']),
		);

		const comparison = compareBaseline(baseline, document);

		expect(comparison.status).toBe('compatible');
		expect(comparison.findings).toEqual([]);
	});

	it('reports a removed path once rather than also listing every field under it', () => {
		// `GET /v1/note` is the actionable line. A hundred `removed_field` lines
		// beneath it bury it.
		const baseline = pair(
			object({ ok: BOOLEAN, status: STRING, data: object({ revision: STRING }) }, ['ok']),
			object({ path: STRING }, ['path']),
		);
		const document = documentFrom(shell({ paths: {} }));

		const comparison = compareBaseline(baseline, document);

		expect(comparison.findings.map((finding) => finding.code)).toEqual([
			'removed_path',
			'removed_path',
		]);
	});

	it('reports every field of a schema that vanished outside a path, because nothing else names it', () => {
		const baseline = documentFrom(
			shell({ components: { schemas: { Legacy: object({ a: STRING, b: NUMBER }) } } }),
		);

		// The component is unreferenced, so no walk reaches it and nothing is
		// reported. A referenced component that disappears is reported field by field.
		expect(compareBaseline(baseline, documentFrom(shell())).findings).toEqual([]);

		const referenced = documentFrom(
			shell({
				components: { schemas: { Legacy: object({ a: STRING, b: NUMBER }) } },
				paths: { '/v1/legacy': { get: respondsWith({ $ref: '#/components/schemas/Legacy' }) } },
			}),
		);
		const without = documentFrom(
			shell({ paths: { '/v1/legacy': { get: respondsWith(object({})) } } }),
		);

		const comparison = compareBaseline(referenced, without);
		expect(comparison.findings.map((finding) => finding.code)).toEqual(['removed_field', 'removed_field']);
		expect(comparison.findings[0]?.detail).toContain('a');
		expect(comparison.findings[1]?.detail).toContain('b');
	});

	it('does not read a reordered union as a change to the contract', () => {
		// `oneOf` branches are merged in place, with no index in the location, so
		// reordering them cannot invent findings. An index would.
		const baseline = documentFrom(
			shell({
				paths: {
					'/v1/note': {
						get: respondsWith({
							oneOf: [object({ kind: STRING }, ['kind']), object({ total: NUMBER }, ['total'])],
						}),
					},
				},
			}),
		);
		const document = documentFrom(
			shell({
				paths: {
					'/v1/note': {
						get: respondsWith({
							oneOf: [object({ total: NUMBER }, ['total']), object({ kind: STRING }, ['kind'])],
						}),
					},
				},
			}),
		);

		expect(compareBaseline(baseline, document).findings).toEqual([]);
	});

	it('requires a field in every branch of a union before it counts as required', () => {
		// Intersecting `required` is what keeps a union from being read as stricter
		// than it is: a field one branch demands is not demanded by the union.
		const baseline = documentFrom(
			shell({
				paths: {
					'/v1/note/write': {
						post: accepts({
							oneOf: [object({ a: STRING }, ['a']), object({ b: STRING }, ['b'])],
						}),
					},
				},
			}),
		);

		expect(compareBaseline(baseline, baseline).findings).toEqual([]);
		expect(compareBaseline(baseline, documentFrom(shell({ paths: {} }))).findings.map((f) => f.code)).toEqual([
			'removed_path',
		]);
	});

	it('stops at a recursive schema instead of walking it forever', () => {
		// A component that refers to itself is legal JSON Schema. The reference stack
		// breaks the cycle; a gate that hangs in a pre-commit hook is worse than one
		// that reports nothing.
		const recursive = object({ name: STRING }, ['name']);
		const document = documentFrom(
			shell({
				components: {
					schemas: {
						Tree: { type: 'object', properties: { name: STRING, child: { $ref: '#/components/schemas/Tree' } } },
					},
				},
				paths: { '/v1/tree': { get: respondsWith({ $ref: '#/components/schemas/Tree' }) } },
			}),
		);

		expect(recursive.type).toBe('object');
		expect(compareBaseline(document, document).findings).toEqual([]);
	});

	/* -- the version-change escape hatch ---------------------------------- */

	it('skips the comparison when info.version changes, and says so by name', () => {
		const baseline = pair(object({ ok: BOOLEAN }, ['ok']), object({ path: STRING }, ['path']));
		const document = documentFrom(
			shell({
				info: { title: 'Multi-Agent MCP', version: 'v2' },
				// Every baseline path is gone. Under a same-version comparison that is
				// two `removed_path` findings, forever, with no way forward.
				paths: {},
			}),
		);

		const comparison = compareBaseline(baseline, document);

		expect(comparison.status).toBe('skipped_version_change');
		expect(comparison.findings).toEqual([]);
		expect(comparison.baselineVersion).toBe('v1');
		expect(comparison.documentVersion).toBe('v2');
		expect(formatAuditReport(audit({ baseline, document }))).toContain('SKIPPED');
	});

	it('names both versions in the skip, because a skip without them is a shrug', () => {
		const note = versionChangeNote('v1', 'v2');

		expect(note.code).toBe('version_change');
		expect(note.detail).toContain("'v1'");
		expect(note.detail).toContain("'v2'");
	});

	it('does not open the hatch on a version that was never recorded', () => {
		// The hatch requires positive evidence. A baseline that never recorded a
		// version is a malformed baseline, and treating it as a version change would
		// let it silently unlock the check.
		const baseline = documentFrom(
			shell({
				info: { title: 'Multi-Agent MCP' },
				paths: { '/v1/note': { get: respondsWith(object({ ok: BOOLEAN }, ['ok'])) } },
			}),
		);
		const document = documentFrom(shell({ paths: {} }));

		const comparison = compareBaseline(baseline, document);

		expect(comparison.status).toBe('breaking');
		expect(comparison.baselineVersion).toBe('');
		expect(comparison.findings.map((finding) => finding.code)).toEqual(['removed_path']);
	});

	it('reports the skip as a note on a passing report, never as a finding', () => {
		const baseline = documentFrom(shell({ info: { title: 'Multi-Agent MCP', version: 'v1' } }));
		const document = documentFrom(shell({ info: { title: 'Multi-Agent MCP', version: 'v3' } }));

		const report = audit({ baseline, document });

		expect(report.status).toBe('pass');
		expect(report.findings).toEqual([]);
		expect(report.notes).toHaveLength(1);
		expect(formatAuditReport(report)).toContain("to 'v3'");
	});

	/* -- the first commit -------------------------------------------------- */

	it('passes without crashing when there is no baseline at all', () => {
		const document = pair(object({ ok: BOOLEAN }, ['ok']), object({ path: STRING }, ['path']));

		const comparison = compareBaseline(null, document);

		expect(comparison.status).toBe('no_baseline');
		expect(comparison.findings).toEqual([]);
		expect(comparison.baselineVersion).toBe('');
		expect(comparison.documentVersion).toBe('v1');
	});

	it('says the absence is the first-commit case rather than a skip', () => {
		// A note that reads like a skip trains everyone to ignore notes.
		const note = noBaselineNote(ARTIFACT);

		expect(note.detail).toContain('never been committed');
		expect(note.detail).toContain(ARTIFACT);
		expect(note.detail).not.toContain('SKIPPED');
	});

	it('passes the whole report with no baseline and every other check green', () => {
		const report = audit();

		expect(report.status).toBe('pass');
		expect(report.notes.map((note) => note.code)).toEqual(['no_baseline']);
	});

	/* -- purity ------------------------------------------------------------ */

	it('returns the same report for the same two documents, twice', () => {
		const baseline = pair(
			object({ ok: BOOLEAN, status: STRING }, ['ok']),
			object({ path: STRING, revision: STRING }),
		);
		const document = pair(object({ ok: BOOLEAN }, ['ok']), object({ path: STRING }, ['path']));

		const first = compareBaseline(baseline, document);
		const second = compareBaseline(baseline, document);

		expect(second).toEqual(first);
		expect(formatAuditReport(audit({ baseline, document }))).toBe(
			formatAuditReport(audit({ baseline, document })),
		);
	});

	it('produces one report whatever order the two documents are written in', () => {
		// Key order in the JSON is not information. Two documents that differ only in
		// it must produce one report, or a `git diff` that touched nothing would fail
		// the gate.
		const baseline = pair(object({ ok: BOOLEAN, status: STRING }, ['ok']), object({ path: STRING }, ['path']));
		const document = pair(object({ ok: BOOLEAN }, ['ok']), object({ path: STRING }, ['path']));
		const reordered = documentFrom({
			paths: document['paths'],
			info: { title: 'Multi-Agent MCP', version: 'v1' },
			components: { parameters: {}, schemas: {} },
			webhooks: {},
			openapi: '3.1.0',
		});

		const once = formatAuditReport(audit({ baseline, document }));

		expect(formatAuditReport(audit({ baseline, document: reordered }))).toBe(once);
		expect(once).toContain('[breaking] removed_field');
	});
});

/* -------------------------------------------------------------------------- *
 * Check 4 — every error code in a schema exists in src/types.ts
 * -------------------------------------------------------------------------- */

describe('check 4: every error code in a schema exists in src/types.ts', () => {
	/** An error envelope whose `code` is an enum of `codes`. */
	function withErrorCodes(...codes: readonly string[]): JsonObject {
		return documentFrom(
			shell({
				paths: {
					'/v1/note/write': {
						post: {
							responses: {
								'409': {
									content: {
										'application/json': {
											schema: object({
												ok: BOOLEAN,
												error: object({ code: { type: 'string', enum: [...codes] } }, ['code']),
											}),
										},
									},
								},
							},
						},
					},
				},
			}),
		);
	}

	it('accepts the codes the registry declares', () => {
		const document = withErrorCodes('REVISION_CONFLICT', 'FILE_LOCKED');

		expect(auditErrorCodes(document, ERROR_CODES)).toEqual([]);
	});

	it('fails for a code the registry does not declare, naming the code', () => {
		const document = withErrorCodes('REVISION_CONFLICT', 'REVISION_CONFLIKT');

		const findings = auditErrorCodes(document, ERROR_CODES);

		expect(findings).toHaveLength(1);
		expect(findings[0]?.check).toBe('error_codes');
		expect(findings[0]?.code).toBe('unknown_error_code');
		expect(findings[0]?.detail).toContain('REVISION_CONFLIKT');
		expect(findings[0]?.detail).toContain('src/types.ts');
		// The location is a JSON pointer with `~1` for every slash, so it can be
		// pasted straight into a pointer resolver rather than being an approximation.
		expect(findings[0]?.detail).toContain('#/paths/~1v1~1note~1write/post');
		expect(findings[0]?.detail).toContain('properties/code/enum');
	});

	it('reaches a code nested inside a component schema', () => {
		const document = documentFrom(
			shell({
				components: {
					schemas: {
						ErrorBody: object({ code: { type: 'string', enum: ['NOT_A_CODE'] } }, ['code']),
					},
				},
				paths: {
					'/v1/note': { get: respondsWith({ $ref: '#/components/schemas/ErrorBody' }) },
				},
			}),
		);

		expect(auditErrorCodes(document, ERROR_CODES)[0]?.detail).toContain('NOT_A_CODE');
	});

	it('does not report a `code` enum that is not made of error codes', () => {
		// `code` is a common property name. A document that uses it for something else
		// would otherwise fail on every run, which is how a gate gets ignored.
		const document = documentFrom(
			shell({
				paths: {
					'/v1/search/status': {
						get: respondsWith(object({ code: { type: 'string', enum: ['ready', 'stale'] } })),
					},
				},
			}),
		);

		expect(auditErrorCodes(document, ERROR_CODES)).toEqual([]);
	});

	it('reads the registry rather than a list the caller chose', () => {
		const document = withErrorCodes('REVISION_CONFLICT');

		expect(auditErrorCodes(document, ERROR_CODES)).toEqual([]);
		expect(auditErrorCodes(document, ['AUTH_REQUIRED'])).toHaveLength(1);
	});

	it('accepts the real document, which declares no codes yet', () => {
		expect(auditErrorCodes(documentFrom(shell()), ERROR_CODES)).toEqual([]);
	});
});

/* -------------------------------------------------------------------------- *
 * Check 5 — every scope exists in the canonical list
 * -------------------------------------------------------------------------- */

describe('check 5: every scope exists in the canonical list', () => {
	const withScopes = (...scopes: readonly string[]): JsonObject =>
		documentFrom(
			shell({
				paths: {
					'/v1/note': { get: respondsWith(object({}), { 'x-scopes': [...scopes] }) },
				},
			}),
		);

	it('accepts the scopes the canonical list declares', () => {
		expect(auditScopes(withScopes('vault:read', 'links:read'), [], SCOPES)).toEqual([]);
	});

	it('fails for a route declaring a scope outside the list, naming the scope', () => {
		const findings = auditScopes(withScopes('vault:read', 'vault:reed'), [], SCOPES);

		expect(findings).toHaveLength(1);
		expect(findings[0]?.check).toBe('scopes');
		expect(findings[0]?.code).toBe('unknown_scope');
		expect(findings[0]?.detail).toContain('vault:reed');
		expect(findings[0]?.detail).toContain('GET /v1/note');
		expect(findings[0]?.detail).toContain('src/core/auth/scopes.ts');
	});

	it('fails for a toggle registry scope outside the list, naming the scope', () => {
		const findings = auditScopes(withScopes(), ['vault:write'], SCOPES);

		expect(findings).toHaveLength(1);
		expect(findings[0]?.detail).toContain('toggle registry');
		expect(findings[0]?.detail).toContain('vault:write');
	});

	it('names a scope that is not a string rather than crashing on it', () => {
		const document = documentFrom(
			shell({ paths: { '/v1/note': { get: respondsWith(object({}), { 'x-scopes': [42] }) } } }),
		);

		const findings = auditScopes(document, [], SCOPES);

		expect(findings).toHaveLength(1);
		expect(findings[0]?.detail).toContain('GET /v1/note');
	});

	it('does not require the extension on a route that declares no scopes', () => {
		// `GET /v1/capabilities` is reachable without a credential, so "declares
		// nothing" is the correct shape for it.
		expect(auditScopes(documentFrom(shell({ paths: { '/v1/capabilities': { get: respondsWith(object({})) } } })), [], SCOPES)).toEqual(
			[],
		);
	});

	it('holds the real toggle registry to the real canonical list', () => {
		const registry = toggleScopes();

		expect(registry.length).toBeGreaterThan(0);
		expect(auditScopes(documentFrom(shell()), registry, SCOPES)).toEqual([]);
	});

	it('declares every registry scope in the canonical list, which is the invariant', () => {
		for (const toggle of FEATURE_TOGGLES) {
			for (const scope of toggle.scopes) {
				expect(SCOPES, `the ${toggle.id} toggle declares ${scope}`).toContain(scope);
			}
		}
	});

	/* -- the canonical list is the documented one ------------------------- */

	it('mirrors docs/internal/credentials.md exactly, in order', () => {
		// The same arrangement `ERROR_CODES` has with docs/internal/api-contract.md, for the
		// same reason: the doc was once ahead of the code and nothing failed. A
		// canonical list that drifts from the document it claims to encode is a
		// second source of truth wearing the first one's name.
		expect([...SCOPES]).toEqual([...documentedScopes()]);
	});

	it('rejects a scope a route misspells at compile time, before the gate ever runs', () => {
		// `openapi3-ts` types `x-` keys as `any`, so the declaration itself cannot be
		// checked. `scopeExtension` is what makes it checkable, and this case is what
		// proves the assertion is live rather than decorative: remove the
		// `@ts-expect-error` and `task typecheck` fails.
		expect(scopeExtension('vault:read')).toEqual({ 'x-scopes': ['vault:read'] });

		// @ts-expect-error vault:reed is not a scope
		expect(scopeExtension('vault:reed')).toEqual({ 'x-scopes': ['vault:reed'] });
	});
});

/**
 * The fenced block under "Scopes" in docs/internal/credentials.md.
 *
 * Parsed the way `tests/unit/error-codes.test.ts` parses the error-code block, and
 * with the same two concessions to a maintainer's formatting: the fence may be
 * `text`, `txt`, or untagged, and it need not be the first thing under the heading —
 * that section explains what a scope is before listing them. The search stops at
 * the next heading, so a fence borrowed from a later section cannot be read as this
 * one's. A block this parser cannot find is a failure with a message that says what
 * to do, because a parser that cannot find its block cannot report whether the
 * registry agrees with it.
 */
function documentedScopes(): readonly string[] {
	const source = readFileSync(join(REPO_ROOT, 'docs', 'internal', 'credentials.md'), 'utf8');
	const heading = /^#{2,3}[ \t]+Scopes[ \t]*\r?\n([\s\S]*?)(?=^#{1,3}[ \t])/m.exec(source);
	const fence = heading?.[1] === undefined ? null : /```(?:text|txt)?[ \t]*\r?\n([\s\S]*?)```/.exec(heading[1]);
	if (fence === null || fence[1] === undefined) {
		throw new Error(
			'docs/internal/credentials.md no longer has a "Scopes" heading containing a ```text fence of ' +
				'scopes. A canonical list that no longer mirrors its document is a second source of ' +
				'truth, so update src/core/auth/scopes.ts and this test in the same change.',
		);
	}
	return fence[1]
		.split(/\r?\n/)
		.flatMap((line) => line.trim().split(/\s+/))
		.filter((entry) => entry.length > 0);
}

/* -------------------------------------------------------------------------- *
 * The report, and the runner
 * -------------------------------------------------------------------------- */

describe('the report', () => {
	it('names every check it ran, so "five checks" and "which failed" are answerable', () => {
		const report = audit({ routes: routes('GET /v1/nothing') });

		const header = lines(report)[0];

		expect(header).toContain('FAIL');
		expect(header).toContain('routes=1 findings');
		expect(header).toContain('staleness=ok');
		expect(header).toContain('breaking=ok');
		expect(header).toContain('error_codes=ok');
		expect(header).toContain('scopes=ok');
	});

	it('prints a passing report as a pass, with nothing invented', () => {
		const report = audit();

		expect(lines(report)[0]).toContain('PASS');
		expect(report.findings).toEqual([]);
	});
});

describe('the baseline failure classifier', () => {
	it('reads both of git\'s "not in HEAD" messages as an absent baseline', () => {
		expect(classifyBaselineFailure("fatal: path 'api/openapi.json' does not exist in 'HEAD'\n")).toBe(
			'absent',
		);
		// The message for a path that exists in the working tree and not in the commit.
		// It is the ordinary first-commit case, and a classifier written from memory
		// of the other one treats it as a failure — which fails the gate on the very
		// commit that introduces the artifact.
		expect(
			classifyBaselineFailure("fatal: path 'api/openapi.json' exists on disk, but not in 'HEAD'\n"),
		).toBe('absent');
	});

	it('reads anything else as an error, because an error must not skip the check', () => {
		// This is the line that keeps a broken git from switching the most important
		// check off while the report claims the same thing it claims on a fresh repo.
		expect(classifyBaselineFailure('fatal: not a git repository (or any of the parent directories)')).toBe(
			'error',
		);
		expect(classifyBaselineFailure('')).toBe('error');
		expect(classifyBaselineFailure("fatal: path 'api/openapi.json' does not exist in 'main'")).toBe('error');
	});
});

interface RunnerResult {
	readonly code: number;
	readonly stdout: string;
	readonly stderr: string;
}

const EXIT_UNKNOWN = 1;

/** The delivered mode, run as a child process: argv, `git`, and the exit code are its contract. */
function runRunner(args: readonly string[]): Promise<RunnerResult> {
	return new Promise((settle) => {
		execFile(process.execPath, [RUNNER, ...args], { cwd: REPO_ROOT }, (error, stdout, stderr) => {
			settle({
				code: error === null ? 0 : typeof error.code === 'number' ? error.code : EXIT_UNKNOWN,
				stdout,
				stderr,
			});
		});
	});
}

describe('the runner', () => {
	it('passes the real repository, with the real baseline read from HEAD', async () => {
		const result = await runRunner(['contract', ARTIFACT]);

		expect(result.stdout).toContain('contract check: PASS');
		expect(result.stdout).toContain('routes=ok');
		expect(result.stdout).toContain('breaking=ok');
		expect(result.stderr).toBe('');
		expect(result.code).toBe(0);
	}, 60_000);

	it('fails with exit 1 on a committed artifact that is not what the routes generate', async () => {
		const workspace = await mkdtemp(join(tmpdir(), 'multi-agent-mcp-contract-check-test-'));

		try {
			const corrupted = join(workspace, 'openapi.json');
			await writeFile(corrupted, '{"openapi":"3.1.0","paths":{"/v1/extra":{}}}\n', 'utf8');

			const result = await runRunner(['contract', corrupted]);

			expect(result.code).toBe(1);
			expect(result.stdout).toBe('');
			expect(result.stderr).toContain('contract check: FAIL');
			expect(result.stderr).toContain('[staleness] stale_document');
			// The artifact is not in HEAD, and that is reported as what it is.
			expect(result.stderr).toContain('[no_baseline]');
		} finally {
			await rm(workspace, { recursive: true, force: true });
		}
	}, 60_000);

	it('proves the defect with the real generator, not a hand-written document', async () => {
		// The claim check 1 rests on is that a route added without a schema is served
		// and invisible. That is a claim about `@hono/zod-openapi` and about Hono, so
		// it is demonstrated with both rather than with a fixture asserting the
		// conclusion: a schema'd route reaches the document, and the route beside it,
		// registered with `app.get`, does not.
		const { OpenAPIHono, createRoute, z } = await import('@hono/zod-openapi');
		const app = new OpenAPIHono();

		app.openapi(
			createRoute({
				method: 'get',
				path: '/v1/health',
				responses: {
					200: { content: { 'application/json': { schema: z.object({ ok: z.boolean() }) } } },
				},
			}),
			(c) => c.json({ ok: true }),
		);
		app.get('/v1/undocumented', (c) => c.text('served'));

		const generated = app.getOpenAPI31Document(
			{ openapi: '3.1.0', info: { title: 'Multi-Agent MCP', version: 'v1' } },
			{ unionPreferredType: 'oneOf', sortComponents: 'alphabetically' },
		);
		const document = documentFrom(generated);

		// Both routes are served. Hono's table holds the schema'd route once here —
		// the generator does not always register it twice — and the de-duplication in
		// `buildContract` is what keeps the report stable either way.
		expect([...new Set(app.routes.map((route) => `${route.method} ${route.path}`))].sort()).toEqual([
			'GET /v1/health',
			'GET /v1/undocumented',
		]);
		// Only one is described.
		expect([...documentedOperations(document)]).toEqual(['GET /v1/health']);

		const findings = auditRouteSchemas(
			routes('GET /v1/health', 'GET /v1/undocumented'),
			document,
		);

		expect(findings.map((finding) => finding.code)).toEqual(['missing_schema']);
		expect(findings[0]?.detail).toContain('GET /v1/undocumented');
	});
});