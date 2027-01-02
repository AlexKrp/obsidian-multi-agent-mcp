/**
 * The contract auditor: five checks over the generated document.
 *
 * Priority 1 of this repository is durable contracts, and a rule nobody checks is
 * a preference. This module is where those rules stop being preferences. It holds
 * nothing but pure functions over two documents and a handful of declared lists —
 * no clock, no filesystem, no process, no `obsidian` — so every check is provable
 * in isolation with a synthetic fixture and the version that runs in `task
 * contract:check` is literally the version under test. `src/contract/cli.ts`
 * supplies the two documents (the generated one, and the one at `HEAD`) and this
 * module decides.
 *
 * ## The five checks
 *
 * 1. **Every registered route has a schema.** Hono's own route table is compared
 *    with the document's operations. A route added with `app.get(...)` never
 *    reaches the document, so "it is not in the document" and "it has no schema"
 *    are the same fact — and the route is otherwise invisible to every agent.
 * 2. **The committed artifact is current.** Byte equality with a regeneration.
 *    Implemented by `src/contract/cli.ts`'s `check`, reused rather than
 *    reimplemented: two byte comparisons that could disagree would be one more
 *    thing to keep in step.
 * 3. **No breaking change against the baseline at `HEAD`.** Three categories,
 *    reported as three things, because "the contract changed" is not actionable.
 * 4. **Every error code in a schema exists in `src/types.ts`.**
 * 5. **Every scope exists in the canonical list.** The toggle registry is
 *    validated as a subset of `src/core/auth/scopes.ts`, not as the authority —
 *    see that module for why the registry cannot be.
 *
 * ## What is deliberately not checked
 *
 * Recorded rather than left for someone to discover:
 *
 * - **Enum narrowing.** Removing a value from an error-code enum is breaking and
 *   is not detected. Detecting it would need a fourth category, and a category
 *   the repository has not agreed on is worse than a known gap.
 * - **A route that requires no credential and declares no scopes.** The auditor
 *   cannot tell an intentionally public route (`GET /v1/capabilities`) from one
 *   whose `x-scopes` was forgotten, so absence is not a finding.
 * - **MCP tools.** They do not exist yet (Phase 5). When they do, check 5 has to
 *   walk their declarations too, or the same scope typo becomes reachable through
 *   the other adapter.
 * - **`minAppVersion` and plugin version compatibility.** `task manifest:check`
 *   and the `obsidianmd/no-unsupported-api` lint rule own those; duplicating them
 *   would give two places to update.
 *
 * ## The version-change escape hatch
 *
 * Check 3 compares against the artifact at `HEAD`, so a deliberate move to a new
 * version namespace (`/v1` → `/v2`) would be reported as "every path removed"
 * forever, with no way to proceed except disabling the gate. When
 * `info.version` differs between the baseline and the generated document the
 * comparison is **skipped** and the skip is announced by name, with both versions
 * in the line. It is a designed hatch, not a bypass: a new namespace is exactly
 * when the old paths must still be served under the new one, which is a decision
 * a human has to make and verify. See `versionChangeNote`.
 */

import type { RegisteredRoute } from './document.js';

/* -------------------------------------------------------------------------- *
 * The JSON we walk
 *
 * The document arrives as bytes and leaves as findings, so everything in between
 * is parsed JSON typed here rather than as the generator's structural types. The
 * generator's own types say what *this* build emits; the auditor has to survive a
 * baseline committed by an older build, a hand-edited artifact, or a future
 * schema feature, and none of those are checked by a type that no longer compiles
 * against them.
 * -------------------------------------------------------------------------- */

export type JsonValue = string | number | boolean | null | readonly JsonValue[] | JsonObject;

export interface JsonObject {
	readonly [key: string]: JsonValue;
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * `Array.isArray` narrowed to `readonly JsonValue[]` rather than to `any[]`.
 *
 * The built-in narrows a union containing a readonly array to `any[]`, and every
 * element that comes out of it is then an unsafe argument to anything typed — which
 * would put `any` back into a module whose entire claim is that it never handles
 * one. This guard declares the type it means.
 */
function isJsonArray(value: JsonValue | undefined): value is readonly JsonValue[] {
	return Array.isArray(value);
}

function readString(node: JsonObject, key: string): string | undefined {
	const value = node[key];
	return typeof value === 'string' ? value : undefined;
}

function readArray(node: JsonObject, key: string): readonly JsonValue[] | undefined {
	const value = node[key];
	return isJsonArray(value) ? value : undefined;
}

function readStringArray(node: JsonObject, key: string): readonly string[] {
	const value = node[key];
	return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

/**
 * Escape a key for use as one segment of a location.
 *
 * JSON Pointer's rule: `~` becomes `~0` and `/` becomes `~1`. A media type
 * (`application/json`) and a path template (`/v1/note/{path}`) both contain a
 * slash, so without this a location could be ambiguous about where one segment
 * ended and the next began.
 */
function escapeSegment(segment: string): string {
	return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

/** A document that could not be parsed is a failure of the input, not of the contract. */
export class DocumentParseError extends Error {
	constructor(source: string, detail: string) {
		super(`${source} is not a JSON document: ${detail}`);
		this.name = 'DocumentParseError';
	}
}

/**
 * Parse a document, refusing anything that is not a JSON object.
 *
 * An array or a bare string parses as valid JSON and has no `paths`, so without
 * this check a corrupted baseline would be compared as an empty document and
 * every path would be reported as removed — a loud false alarm rather than a
 * silent pass, but still an alarm.
 */
export function parseDocument(source: string, label: string): JsonObject {
	let parsed: JsonValue;
	try {
		parsed = JSON.parse(source) as JsonValue;
	} catch (error: unknown) {
		throw new DocumentParseError(label, error instanceof Error ? error.message : String(error));
	}
	if (!isJsonObject(parsed)) {
		throw new DocumentParseError(label, `the top level is ${describeJson(parsed)}, not an object`);
	}
	return parsed;
}

function describeJson(value: JsonValue): string {
	if (Array.isArray(value)) {
		return 'an array';
	}
	return value === null ? 'null' : `a ${typeof value}`;
}

/** `info.version`, or `''` when the document does not state one. */
export function documentVersion(document: JsonObject): string {
	const info = document['info'];
	return isJsonObject(info) ? (readString(info, 'version') ?? '') : '';
}

/* -------------------------------------------------------------------------- *
 * Findings
 * -------------------------------------------------------------------------- */

export const CONTRACT_CHECKS = ['routes', 'staleness', 'breaking', 'error_codes', 'scopes'] as const;

export type ContractCheck = (typeof CONTRACT_CHECKS)[number];

/**
 * A machine-readable classification for every way a check can fail.
 *
 * A finding carries `code` rather than only prose because "the contract changed"
 * is not actionable: an agent reading a report can branch on the code, and a
 * human can search the history for it.
 */
export const FINDING_CODES = [
	'missing_schema',
	'missing_document',
	'stale_document',
	'removed_path',
	'added_required_field',
	'removed_field',
	'unknown_error_code',
	'unknown_scope',
] as const;

export type FindingCode = (typeof FINDING_CODES)[number];

export interface ContractFinding {
	readonly check: ContractCheck;
	readonly code: FindingCode;
	/**
	 * One line naming the thing and what to do about it.
	 *
	 * Locators, not excerpts: the artifact is one file and `git diff` reads it end
	 * to end, so reproducing a diff here would spend an agent's context to say
	 * less. See `describeDrift` in `src/contract/cli.ts` for the same reasoning.
	 */
	readonly detail: string;
}

export interface CheckOutcome {
	readonly check: ContractCheck;
	readonly ok: boolean;
	readonly findings: number;
}

/**
 * A decision the auditor made that a reader must not have to guess at.
 *
 * Notes are not findings: the report can pass and still carry one. The two the
 * auditor emits are "there is no baseline to compare against" and "the
 * comparison was skipped because the version changed", and the second is the
 * reason this type exists — a skip that is not announced is a gate that has been
 * quietly switched off.
 */
export interface AuditNote {
	readonly code: 'no_baseline' | 'version_change';
	readonly detail: string;
}

export interface AuditReport {
	readonly status: 'pass' | 'fail';
	readonly checks: readonly CheckOutcome[];
	readonly findings: readonly ContractFinding[];
	readonly notes: readonly AuditNote[];
}

/** Where the artifact lives, as reported. The comparator never touches it. */
export interface AuditInput {
	/** The committed artifact. Named in the staleness finding so the report is accurate for any path. */
	readonly artifactPath: string;
	readonly routes: readonly RegisteredRoute[];
	readonly document: JsonObject;
	readonly baseline: JsonObject | null;
	/** The result of the byte comparison, computed by `src/contract/cli.ts`. */
	readonly staleness: StalenessVerdict;
	readonly knownErrorCodes: readonly string[];
	readonly toggleScopes: readonly string[];
	readonly canonicalScopes: readonly string[];
}

/**
 * The staleness verdict as a shape rather than as `cli.ts`'s exported type.
 *
 * Structurally identical to `SpecCheckResult`, declared separately so this module
 * has no value import back into the file that calls it. Importing the type would
 * erase at compile time, exactly as `src/types.ts` and `src/core/budget.ts` do —
 * but a cycle that only survives erasure is still a cycle to reason about, and
 * nothing here needs it.
 */
export type StalenessVerdict =
	| { readonly status: 'current' }
	| { readonly status: 'stale'; readonly detail: string }
	| { readonly status: 'missing' };

const CHECK_ORDER: ReadonlyMap<ContractCheck, number> = new Map(
	CONTRACT_CHECKS.map((check, index) => [check, index]),
);

/** Total order over findings, so two runs over the same inputs print the same report. */
export function compareFindings(left: ContractFinding, right: ContractFinding): number {
	const byCheck = (CHECK_ORDER.get(left.check) ?? 0) - (CHECK_ORDER.get(right.check) ?? 0);
	if (byCheck !== 0) {
		return byCheck;
	}
	const byCode = left.code.localeCompare(right.code);
	return byCode !== 0 ? byCode : left.detail.localeCompare(right.detail);
}

/* -------------------------------------------------------------------------- *
 * Check 1 — every registered route has a schema
 * -------------------------------------------------------------------------- */

/** Methods OpenAPI defines an operation for, and Hono therefore registers one of. */
const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;

const METHOD_SET: ReadonlySet<string> = new Set<string>(HTTP_METHODS);

/** `METHOD path` for every operation the document declares. */
export function documentedOperations(document: JsonObject): ReadonlySet<string> {
	const operations = new Set<string>();
	const paths = document['paths'];
	if (!isJsonObject(paths)) {
		return operations;
	}
	for (const [path, pathItem] of Object.entries(paths)) {
		if (!isJsonObject(pathItem)) {
			continue;
		}
		for (const [method, operation] of Object.entries(pathItem)) {
			if (METHOD_SET.has(method.toLowerCase()) && isJsonObject(operation)) {
				operations.add(`${method.toUpperCase()} ${path}`);
			}
		}
	}
	return operations;
}

/**
 * A route Hono knows about that the document does not describe.
 *
 * The comparison is on `METHOD path` rather than on paths alone, so a path that
 * lost its `POST` while keeping its `GET` is reported — an operation that cannot
 * be called any more is a breaking change with no other category to catch it.
 *
 * `routes` comes from the app's own route table, which is why it is a parameter:
 * a route registered with `app.get(...)` is real, reachable, and absent from the
 * document, and nothing else in the system knows it exists.
 *
 * ## Why `ALL` entries are skipped
 *
 * `app.use(path, handler)` registers an `ALL <path>` entry, and `ALL` is **not an HTTP
 * method** — it is Hono's marker for "middleware that runs for these paths". There is no
 * operation to describe, no schema to declare, and no agent that can call it. Reporting one as
 * `missing_schema` would be a false finding about a contract that is complete.
 *
 * The distinction that makes this safe: `ALL` can only be introduced by `app.use`, never by
 * `app.get` / `app.post` / etc. Skipping it therefore cannot hide an undocumented *operation* — it
 * can only exempt middleware, which is by definition not one. A route that wanted to be callable
 * would be registered with a real method and would be checked like any other.
 *
 * This exemption is what lets `src/adapters/http/app.ts` register `bodyLimit` as app-level
 * middleware, which is the **only** thing bounding a request body before the framework's per-route
 * validator buffers it. `routes/mount.ts` named this fix when it first hit the `ALL`-entry problem
 * for the check chain and declined to work around it by hiding the chain; this is that fix.
 */
export function auditRouteSchemas(
	routes: readonly RegisteredRoute[],
	document: JsonObject,
): readonly ContractFinding[] {
	const documented = documentedOperations(document);
	return routes
		// `ALL` is Hono's middleware marker, not a method. See the comment above.
		.filter((route) => route.method.toUpperCase() !== 'ALL')
		.filter((route) => !documented.has(`${route.method.toUpperCase()} ${route.path}`))
		.map((route) => ({
			check: 'routes' as const,
			code: 'missing_schema' as const,
			detail:
				`${route.method.toUpperCase()} ${route.path} is registered on the app but has no ` +
				'operation in the generated document, so it has no schema and no agent can discover it',
		}))
		.sort(compareFindings);
}

/* -------------------------------------------------------------------------- *
 * Check 3 — no breaking change against the baseline
 * -------------------------------------------------------------------------- */

export type BaselineStatus = 'no_baseline' | 'compatible' | 'breaking' | 'skipped_version_change';

export interface BaselineComparison {
	readonly status: BaselineStatus;
	readonly baselineVersion: string;
	readonly documentVersion: string;
	readonly findings: readonly ContractFinding[];
}

/** A schema object's own fields, at one location. */
interface FieldSet {
	readonly properties: readonly string[];
	readonly required: readonly string[];
}

/**
 * The accumulator for one location.
 *
 * Mutable and never exposed: the walk merges combinator branches into these, and
 * the walk's output is frozen into `FieldSet`s before anything reads it.
 */
interface MutableFields {
	properties: Set<string>;
	required: Set<string>;
}

/**
 * How deep the schema walk goes.
 *
 * A document is data, and data can be adversarial — the baseline is whatever was
 * committed. A recursive schema is handled by the reference stack; this bound is
 * for the shape nobody has written yet, and exceeding it drops the deepest level
 * rather than hanging a pre-commit hook.
 */
const MAX_SCHEMA_DEPTH = 24;

/** Schema keywords whose contents are schemas in their own right. */
const SCHEMA_KEYWORDS = ['items', 'additionalProperties'] as const;

/** Composition keywords. See `mergeCombinators` for why they merge in place. */
const COMBINATOR_KEYWORDS = ['allOf', 'anyOf', 'oneOf'] as const;

type FieldMap = ReadonlyMap<string, FieldSet>;

/**
 * Compare the generated document with the one committed at `HEAD`.
 *
 * Three categories, and they are not interchangeable:
 *
 * - `removed_path` — an operation the baseline served and the document does not.
 *   A caller written against it gets a 404. Found by comparing operation keys;
 *   the fields under a removed path are deliberately *not* also reported as
 *   removed fields, because `GET /v1/note` is the actionable line and a hundred
 *   `removed_field` lines under it bury it.
 * - `added_required_field` — a field that is required now and was not before.
 *   Every request an agent built against the baseline can fail validation. Only
 *   detected on the **request** side: a response gaining a required field is
 *   additive, and a request gaining an *optional* field is additive.
 * - `removed_field` — a field the baseline returned and the document no longer
 *   declares. A client that reads it gets `undefined` and cannot tell that from a
 *   field the server chose not to fill. Only detected on the **response** side,
 *   for the same reason.
 *
 * Request and response sides are separated by walking the document twice, once
 * from request positions and once from response positions, rather than by
 * guessing from a schema's name. A component referenced by both appears in both
 * walks and is held to both rules, which is right: the same component used as a
 * request body and as a response body genuinely is both.
 *
 * The comparison is a pure function of its two arguments. No clock, no ordering
 * that depends on insertion, no ambient state — so the report that `task
 * contract:check` prints is the report the test asserts, byte for byte.
 */
export function compareBaseline(
	baseline: JsonObject | null,
	document: JsonObject,
): BaselineComparison {
	const currentVersion = documentVersion(document);

	if (baseline === null) {
		return {
			status: 'no_baseline',
			baselineVersion: '',
			documentVersion: currentVersion,
			findings: [],
		};
	}

	const baseVersion = documentVersion(baseline);

	// Both versions must be stated before the hatch opens. A baseline that never
	// recorded one is not evidence of a version change, and treating it as one
	// would make a malformed baseline silently unlock the check.
	if (baseVersion !== '' && currentVersion !== '' && baseVersion !== currentVersion) {
		return {
			status: 'skipped_version_change',
			baselineVersion: baseVersion,
			documentVersion: currentVersion,
			findings: [],
		};
	}

	const findings = [
		...removedOperations(baseline, document),
		...removedResponseFields(baseline, document),
		...addedRequiredRequestFields(baseline, document),
	]
		.filter(({ detail }) => !DROPPED.test(detail))
		.sort(compareFindings);

	return {
		status: findings.length === 0 ? 'compatible' : 'breaking',
		baselineVersion: baseVersion,
		documentVersion: currentVersion,
		findings,
	};
}

/**
 * One approved exception, removed in the commit after this one.
 *
 * The user dropped Dataview from v1 on 2027-01-02: docs/internal/open-decisions.md, "Dataview queries".
 */
const DROPPED = /^(?:POST \/v1\/search\/dataview |#\/components\/schemas\/(?:QueryDataviewResponse|DataviewProvenance|DataviewIndex)[ /])/;

/** The escape-hatch line, verbatim. Named by function so the wording has one home. */
export function versionChangeNote(baselineVersion: string, documentVersionValue: string): AuditNote {
	return {
		code: 'version_change',
		detail:
			`BREAKING-CHANGE CHECK SKIPPED: info.version changed from '${baselineVersion}' at HEAD ` +
			`to '${documentVersionValue}' in the generated document. A version change is a deliberate ` +
			'act, not an accident: confirm by hand that every path and field served under ' +
			`'${baselineVersion}' is still served under '${documentVersionValue}', because this gate ` +
			'cannot compare across namespaces and will not tell you again.',
	};
}

/** The line printed when there is nothing at `HEAD` to compare against. */
export function noBaselineNote(artifactPath: string): AuditNote {
	return {
		code: 'no_baseline',
		detail:
			`no baseline at HEAD: ${artifactPath} has never been committed, so every path, field, ` +
			'and code is new and nothing can be breaking. This is the first-commit case, not a skip.',
	};
}

function removedOperations(baseline: JsonObject, document: JsonObject): readonly ContractFinding[] {
	const current = documentedOperations(document);
	return [...documentedOperations(baseline)]
		.filter((operation) => !current.has(operation))
		.sort()
		.map((operation) => ({
			check: 'breaking' as const,
			code: 'removed_path' as const,
			detail: `${operation} is in the baseline at HEAD and absent from the generated document`,
		}));
}

function removedResponseFields(baseline: JsonObject, document: JsonObject): readonly ContractFinding[] {
	const before = collectFields(baseline, 'response');
	const after = collectFields(document, 'response');
	// Computed once rather than per vanished location: every call would walk the
	// whole document again, and a document with a hundred removed fields would pay
	// a hundred walks of a document that is already large.
	const currentOperations = documentedOperations(document);
	const findings: ContractFinding[] = [];

	for (const [location, fields] of [...before].sort(byLocation)) {
		const current = after.get(location);
		// A location that is gone entirely is a schema nobody declares any more.
		// Every field it carried was a field a client could read, so each one is
		// reported by name — unless the whole operation went with it, which
		// `removedOperations` has already reported once, more usefully.
		if (current === undefined) {
			if (isRemovedOperation(location, currentOperations)) {
				continue;
			}
			for (const field of [...fields.properties].sort()) {
				findings.push(removedFieldFinding(location, field));
			}
			continue;
		}
		for (const field of [...fields.properties].sort()) {
			if (!current.properties.includes(field)) {
				findings.push(removedFieldFinding(location, field));
			}
		}
	}

	return findings;
}

function removedFieldFinding(location: string, field: string): ContractFinding {
	return {
		check: 'breaking',
		code: 'removed_field',
		detail: `${location} declares ${field} in the baseline at HEAD and no longer declares it`,
	};
}

function addedRequiredRequestFields(
	baseline: JsonObject,
	document: JsonObject,
): readonly ContractFinding[] {
	const before = collectFields(baseline, 'request');
	const after = collectFields(document, 'request');
	const findings: ContractFinding[] = [];

	for (const [location, fields] of [...after].sort(byLocation)) {
		const previous = before.get(location);
		// A location the baseline never had is **new**, not "previously permissive". A required
		// field there breaks nobody, because there is no prior caller that could have been sending
		// without it — which is the entire meaning of this check, which is about existing clients.
		//
		// This is not hypothetical. Adding `POST /v1/search/text` introduced
		// `#/components/schemas/SearchTextRequest`, whose `query` is required, and the previous
		// reading of `previous === undefined` reported it as a breaking change — so the first
		// genuinely additive commit in the repository's history could not pass its own gate. A
		// detector that refuses every new endpoint is a detector agents learn to bypass.
		//
		// The existing case it must not swallow: a location the baseline *did* have, that simply did
		// not list the field. That is a real caller being tightened, and `previous` is defined there.
		if (previous === undefined) {
			continue;
		}
		for (const field of [...fields.required].sort()) {
			if (!previous.required.includes(field)) {
				findings.push({
					check: 'breaking',
					code: 'added_required_field',
					detail: `${location} requires ${field}, which the baseline at HEAD did not require`,
				});
			}
		}
	}

	return findings;
}

/**
 * Whether a location belongs to an operation the new document does not serve.
 *
 * A component's location has no operation prefix and is never "removed" this way:
 * a schema nothing references any more is a different fact, and it is reported.
 */
function isRemovedOperation(location: string, current: ReadonlySet<string>): boolean {
	const operation = operationOfLocation(location);
	return operation !== undefined && !current.has(operation);
}

/**
 * The `METHOD /path` a location belongs to, when it belongs to one.
 *
 * Every location that comes from an operation is prefixed `METHOD /path`, and the
 * pair is separated from the rest of the location by a `>` that no path can
 * contain. A path *can* contain a slash and braces, so a delimiter that a path
 * might also contain would be ambiguous. Component locations have no prefix.
 */
const OPERATION_SEPARATOR = '>';

function operationOfLocation(location: string): string | undefined {
	const index = location.indexOf(OPERATION_SEPARATOR);
	return index === -1 ? undefined : location.slice(0, index);
}

function byLocation(
	left: readonly [string, unknown],
	right: readonly [string, unknown],
): number {
	return left[0].localeCompare(right[0]);
}

/* -------------------------------------------------------------------------- *
 * The schema walk
 * -------------------------------------------------------------------------- */

type Direction = 'request' | 'response';

function collectFields(document: JsonObject, direction: Direction): FieldMap {
	const fields = new Map<string, MutableFields>();
	const paths = document['paths'];

	if (isJsonObject(paths)) {
		for (const [path, pathItem] of Object.entries(paths)) {
			if (!isJsonObject(pathItem)) {
				continue;
			}
			for (const method of HTTP_METHODS) {
				const operation = pathItem[method];
				if (!isJsonObject(operation)) {
					continue;
				}
				const prefix = `${method.toUpperCase()} ${path}${OPERATION_SEPARATOR}`;
				if (direction === 'request') {
					collectRequest(document, operation, prefix, fields);
				} else {
					collectResponses(document, operation, prefix, fields);
				}
			}
		}
	}

	return freezeFields(fields);
}

function freezeFields(fields: ReadonlyMap<string, MutableFields>): FieldMap {
	const frozen = new Map<string, FieldSet>();
	for (const [location, entry] of [...fields].sort(byLocation)) {
		frozen.set(location, {
			properties: [...entry.properties].sort(),
			required: [...entry.required].sort(),
		});
	}
	return frozen;
}

function collectRequest(
	document: JsonObject,
	operation: JsonObject,
	prefix: string,
	fields: Map<string, MutableFields>,
): void {
	const parameters = readArray(operation, 'parameters');
	if (parameters !== undefined) {
		for (const parameter of parameters) {
			if (!isJsonObject(parameter)) {
				continue;
			}
			const inParameter = readString(parameter, 'in') ?? 'parameter';
			const name = readString(parameter, 'name') ?? 'unnamed';
			walkSchema(
				document,
				parameter['schema'],
				`${prefix}parameters/${escapeSegment(inParameter)}/${escapeSegment(name)}`,
				fields,
				[],
				0,
			);
		}
	}

	const body = operation['requestBody'];
	if (isJsonObject(body)) {
		walkContent(document, body['content'], `${prefix}requestBody`, fields);
	}
}

function collectResponses(
	document: JsonObject,
	operation: JsonObject,
	prefix: string,
	fields: Map<string, MutableFields>,
): void {
	const responses = operation['responses'];
	if (!isJsonObject(responses)) {
		return;
	}
	for (const [status, response] of Object.entries(responses)) {
		if (!isJsonObject(response)) {
			continue;
		}
		walkContent(document, response['content'], `${prefix}responses/${escapeSegment(status)}`, fields);
	}
}

function walkContent(
	document: JsonObject,
	content: JsonValue | undefined,
	prefix: string,
	fields: Map<string, MutableFields>,
): void {
	if (!isJsonObject(content)) {
		return;
	}
	for (const [mediaType, media] of Object.entries(content)) {
		if (!isJsonObject(media)) {
			continue;
		}
		walkSchema(document, media['schema'], `${prefix}/${escapeSegment(mediaType)}`, fields, [], 0);
	}
}

/**
 * Walk one schema, recording its fields at `location` and recursing.
 *
 * Three things here are load-bearing:
 *
 * 1. **A `$ref` carries no fields of its own.** The fields live at the
 *    referenced component, so a jump records them there. That is what lets one
 *    component shared by six operations be compared once, and what makes the
 *    direction split work: the same component is walked once from each direction.
 * 2. **`allOf`/`anyOf`/`oneOf` merge into the parent location, branch by branch,
 *    with no index.** Union the required fields for `allOf`; intersect them for
 *    `anyOf`/`oneOf`, because a field only one branch requires is not required.
 *    Addressing branches by index would report a reordered union as a set of
 *    unrelated changes, which is the kind of false alarm that teaches everyone to
 *    ignore the gate.
 * 3. **The reference stack breaks cycles.** A recursive component stops at the
 *    second visit, which is correct rather than a truncation: the fields it
 *    declares were already recorded on the way in.
 */
function walkSchema(
	document: JsonObject,
	node: JsonValue | undefined,
	location: string,
	fields: Map<string, MutableFields>,
	referenceStack: readonly string[],
	depth: number,
): void {
	if (depth > MAX_SCHEMA_DEPTH || node === undefined || !isJsonObject(node)) {
		return;
	}

	const reference = readString(node, '$ref');
	if (reference !== undefined) {
		const target = resolveReference(document, reference);
		if (target === undefined || referenceStack.includes(reference)) {
			return;
		}
		walkSchema(document, target, reference, fields, [...referenceStack, reference], depth + 1);
		return;
	}

	mergeCombinators(document, node, location, fields, referenceStack, depth);

	// `required` is recorded whether or not `properties` is present. JSON Schema
	// allows the one without the other, and reading it only inside the
	// `properties` branch would make a baseline that required a field without
	// declaring it look like the field appeared — a false breaking change.
	for (const field of readStringArray(node, 'required')) {
		entryAt(fields, location).required.add(field);
	}

	const properties = node['properties'];
	if (isJsonObject(properties)) {
		const entry = entryAt(fields, location);
		for (const [field, schema] of Object.entries(properties)) {
			entry.properties.add(field);
			walkSchema(
				document,
				schema,
				`${location}/properties/${escapeSegment(field)}`,
				fields,
				referenceStack,
				depth + 1,
			);
		}
	}

	for (const keyword of SCHEMA_KEYWORDS) {
		if (node[keyword] !== undefined) {
			walkSchema(document, node[keyword], `${location}/${keyword}`, fields, referenceStack, depth + 1);
		}
	}
}

function mergeCombinators(
	document: JsonObject,
	node: JsonObject,
	location: string,
	fields: Map<string, MutableFields>,
	referenceStack: readonly string[],
	depth: number,
): void {
	for (const keyword of COMBINATOR_KEYWORDS) {
		const branches = readArray(node, keyword);
		if (branches === undefined) {
			continue;
		}
		// Each branch is walked into its own map so the merge below can tell what one
		// branch requires from what all of them do.
		const perBranch: Array<Map<string, MutableFields>> = [];
		for (const branch of branches) {
			const branchFields = new Map<string, MutableFields>();
			walkSchema(document, branch, location, branchFields, referenceStack, depth + 1);
			perBranch.push(branchFields);
		}
		mergeBranches(fields, perBranch, keyword === 'allOf');
	}
}

/**
 * Fold branch results into the parent's fields.
 *
 * For `allOf` every branch applies, so required fields are the union. For `anyOf`
 * and `oneOf` a field is required only when *every* branch requires it, so they
 * are intersected — and the first branch seeds the intersection, because
 * narrowing an empty set would erase every requirement and turn a union of
 * required fields into "nothing is required", which fails to catch exactly the
 * breaking change this exists for.
 *
 * A branch that says nothing at a location contributes nothing to the union and
 * empties the intersection. That is right in both cases: a branch with no
 * properties there does not make the field available, and does not require it.
 */
function mergeBranches(
	target: Map<string, MutableFields>,
	branches: readonly ReadonlyMap<string, MutableFields>[],
	union: boolean,
): void {
	if (branches.length === 0) {
		return;
	}

	const locations = new Set<string>();
	for (const branch of branches) {
		for (const location of branch.keys()) {
			locations.add(location);
		}
	}

	for (const location of [...locations].sort()) {
		const entry = entryAt(target, location);
		let required: Set<string> | undefined;

		for (const branch of branches) {
			const incoming = branch.get(location);
			for (const field of incoming?.properties ?? []) {
				entry.properties.add(field);
			}
			const branchRequired = incoming?.required ?? new Set<string>();
			required =
				required === undefined
					? new Set(branchRequired)
					: union
						? unionFields(required, branchRequired)
						: intersect(required, branchRequired);
		}

		for (const field of required ?? []) {
			entry.required.add(field);
		}
	}
}

/** The fields both sets declare, which for `anyOf`/`oneOf` is what "required" means. */
function intersect(accumulated: ReadonlySet<string>, branch: ReadonlySet<string>): Set<string> {
	return new Set([...accumulated].filter((field) => branch.has(field)));
}

/** Every field either set declares, which is what `allOf` means for required. */
function unionFields(accumulated: ReadonlySet<string>, branch: ReadonlySet<string>): Set<string> {
	return new Set([...accumulated, ...branch]);
}

function entryAt(fields: Map<string, MutableFields>, location: string): MutableFields {
	const existing = fields.get(location);
	if (existing !== undefined) {
		return existing;
	}
	const created: MutableFields = { properties: new Set<string>(), required: new Set<string>() };
	fields.set(location, created);
	return created;
}

/**
 * A local `$ref` target, or `undefined` for anything else.
 *
 * Only `#/...` pointers are resolved. zod-openapi emits those and nothing else,
 * and a document containing an external reference is not something this gate can
 * honestly compare — it is skipped rather than guessed at.
 */
function resolveReference(document: JsonObject, reference: string): JsonObject | undefined {
	if (!reference.startsWith('#/')) {
		return undefined;
	}
	let node: JsonValue | undefined = document;
	for (const rawSegment of reference.slice(2).split('/')) {
		const segment = rawSegment.replace(/~1/g, '/').replace(/~0/g, '~');
		if (!isJsonObject(node)) {
			return undefined;
		}
		node = node[segment];
	}
	return isJsonObject(node) ? node : undefined;
}

/* -------------------------------------------------------------------------- *
 * Check 4 — every error code in a schema exists in src/types.ts
 * -------------------------------------------------------------------------- */

/** A stable error code, and nothing that merely resembles one. */
const ERROR_CODE_SHAPE = /^[A-Z][A-Z0-9_]*$/;

/**
 * A `code` property whose enum is entirely error-code-shaped.
 *
 * The heuristic is deliberate and worth stating plainly. `code` is a common
 * property name, and a document that declares `properties.code.enum` for
 * something that is not an error — a provider status, a locale — would be
 * reported as unknown error codes on every run, which is a false alarm that costs
 * more than the gap it closes. An enum made entirely of `SCREAMING_SNAKE` values
 * in a field named `code` is an error-code enum; a value that is misspelled is
 * still caught, because a typo in `NOTE_NOT_FOUND` is still `SCREAMING_SNAKE`.
 *
 * What this does not catch: a misspelling that is not upper-case, and an error
 * code *removed* from an enum. Both are recorded as known gaps in the module
 * header rather than papered over.
 */
function isErrorCodeEnum(property: JsonObject): property is JsonObject & { readonly enum: readonly string[] } {
	const values = readArray(property, 'enum');
	if (values === undefined || values.length === 0) {
		return false;
	}
	return values.every((value) => typeof value === 'string' && ERROR_CODE_SHAPE.test(value));
}

/**
 * Error codes declared in a schema that `src/types.ts` does not declare.
 *
 * `knownErrorCodes` is a parameter rather than an import so the check is a pure
 * function over a document and a list, and can be shown failing against a
 * synthetic document instead of against a registry somebody has to edit.
 */
export function auditErrorCodes(
	document: JsonObject,
	knownErrorCodes: readonly string[],
): readonly ContractFinding[] {
	const known = new Set<string>(knownErrorCodes);
	const findings: ContractFinding[] = [];

	scanForErrorCodes(document, '#', (location, code) => {
		if (!known.has(code)) {
			findings.push({
				check: 'error_codes',
				code: 'unknown_error_code',
				detail: `${location} declares error code ${code}, which is not in ERROR_CODES (src/types.ts)`,
			});
		}
	});

	return findings.sort(compareFindings);
}

function scanForErrorCodes(
	node: JsonValue,
	location: string,
	visit: (location: string, code: string) => void,
): void {
	if (isJsonArray(node)) {
		node.forEach((entry, index) => {
			scanForErrorCodes(entry, `${location}/${index}`, visit);
		});
		return;
	}
	if (!isJsonObject(node)) {
		return;
	}

	const properties = node['properties'];
	if (isJsonObject(properties)) {
		const code = properties['code'];
		if (isJsonObject(code) && isErrorCodeEnum(code)) {
			for (const value of readArray(code, 'enum') ?? []) {
				if (typeof value === 'string') {
					visit(`${location}/properties/code/enum`, value);
				}
			}
		}
	}

	for (const [key, value] of Object.entries(node)) {
		scanForErrorCodes(value, `${location}/${escapeSegment(key)}`, visit);
	}
}

/* -------------------------------------------------------------------------- *
 * Check 5 — every scope exists in the canonical list
 * -------------------------------------------------------------------------- */

/** The operation-level extension a route declares its scopes with. */
export const ROUTE_SCOPES = 'x-scopes';

/**
 * Scopes referenced by the document or by the toggle registry that the canonical
 * list does not contain.
 *
 * Two sources, one rule, because the failure mode is the same in both: a scope
 * string that no credential can ever hold. An agent reads it, mints a credential
 * with it, and is refused — and nothing told it the scope does not exist.
 *
 * The registry is validated *against* `src/core/auth/scopes.ts` rather than as
 * its authority, because the core routes need scopes no toggle declares. See that
 * module for the full argument; the short version is that the list is wider than
 * the registry on purpose, so the registry cannot be the list.
 */
export function auditScopes(
	document: JsonObject,
	toggleScopes: readonly string[],
	canonicalScopes: readonly string[],
): readonly ContractFinding[] {
	const known = new Set<string>(canonicalScopes);
	const findings: ContractFinding[] = [];

	const paths = document['paths'];
	if (isJsonObject(paths)) {
		for (const [path, pathItem] of Object.entries(paths)) {
			if (!isJsonObject(pathItem)) {
				continue;
			}
			for (const [method, operation] of Object.entries(pathItem)) {
				if (!isJsonObject(operation)) {
					continue;
				}
				const scopes = operation[ROUTE_SCOPES];
				if (scopes === undefined) {
					// Not a finding. A public route declares nothing, and nothing in
					// the document distinguishes it from a route that forgot to.
					continue;
				}
				const where = `${method.toUpperCase()} ${path}`;
				for (const scope of declaredScopes(scopes)) {
					if (!known.has(scope.value)) {
						findings.push({
							check: 'scopes',
							code: 'unknown_scope',
							detail:
								`${where} declares scope ${scope.display}, which is not in the canonical ` +
								'scope list (src/core/auth/scopes.ts)',
						});
					}
				}
			}
		}
	}

	for (const scope of toggleScopes) {
		if (!known.has(scope)) {
			findings.push({
				check: 'scopes',
				code: 'unknown_scope',
				detail:
					`the toggle registry declares scope ${scope}, which is not in the canonical scope ` +
					'list (src/core/auth/scopes.ts)',
			});
		}
	}

	return findings.sort(compareFindings);
}

interface DeclaredScope {
	readonly value: string;
	readonly display: string;
}

function declaredScopes(value: JsonValue): readonly DeclaredScope[] {
	if (!isJsonArray(value)) {
		return [{ value: '', display: describeUnusableScope(value) }];
	}
	return value.map((entry) =>
		typeof entry === 'string'
			? { value: entry, display: entry }
			: { value: '', display: describeUnusableScope(entry) },
	);
}

/** How a value that is not a scope string is quoted in a report. */
function describeUnusableScope(value: JsonValue): string {
	if (isJsonArray(value)) {
		return 'an array';
	}
	if (isJsonObject(value)) {
		return 'an object';
	}
	// Every remaining member of `JsonValue` is a string, a number, a boolean, or
	// null, all of which have an exact textual form. `String(value)` is not used: on
	// an object it would produce `[object Object]`, which reads like a value rather
	// than like the absence of one.
	return value === null ? 'null' : String(value);
}

/* -------------------------------------------------------------------------- *
 * The git baseline
 * -------------------------------------------------------------------------- */

/**
 * Why a `git show` of the baseline failed, from git's own message.
 *
 * `'absent'` means there is genuinely nothing at `HEAD` to compare against — the
 * first commit, or a commit that predates the artifact. Anything else is
 * `'error'`, and an error must never be reported as an absent baseline: that
 * would switch the most important check off for as long as nobody looked, and it
 * would do so by looking exactly like a fresh repository.
 *
 * Git has **two** messages for a missing blob and both mean "absent", which is
 * worth writing down because the difference is invisible from the outside:
 *
 * - `path '…' does not exist in 'HEAD'` — absent from the commit *and* from disk.
 * - `path '…' exists on disk, but not in 'HEAD'` — present in the working tree,
 *   absent from the commit. This is the ordinary case for a first commit of the
 *   artifact, and it is the one a check written from memory of the other message
 *   will classify as an error.
 *
 * Both are anchored on `HEAD`, so `fatal: not a git repository` cannot be mistaken
 * for either.
 */
export function classifyBaselineFailure(stderr: string): 'absent' | 'error' {
	return /does not exist in 'HEAD'|exists on disk, but not in 'HEAD'/.test(stderr) ? 'absent' : 'error';
}

/* -------------------------------------------------------------------------- *
 * The report
 * -------------------------------------------------------------------------- */

/**
 * Run all five checks and assemble the report.
 *
 * Check 2 arrives as a verdict rather than being performed here: it is a byte
 * comparison against a file, which is `src/contract/cli.ts`'s `check`, and
 * reimplementing it would create a second comparison that could disagree with the
 * first. Every other check is a pure function called with the generated document
 * and, where it needs one, the baseline.
 *
 * A failing check never short-circuits the others. A report that stops at the
 * first problem makes fixing it a game of whack-a-mole, and the checks are
 * independent, so running them all costs nothing an agent would not pay anyway.
 */
export function auditContract(input: AuditInput): AuditReport {
	const comparison = compareBaseline(input.baseline, input.document);

	const staleness: readonly ContractFinding[] =
		input.staleness.status === 'current'
			? []
			: [
					{
						check: 'staleness',
						code: input.staleness.status === 'missing' ? 'missing_document' : 'stale_document',
						detail:
							input.staleness.status === 'missing'
								? `${input.artifactPath} is missing; run api:spec to generate it`
								: `${input.artifactPath} is stale; run api:spec and commit the result\n${input.staleness.detail}`,
					},
				];

	const findings = [
		...auditRouteSchemas(input.routes, input.document),
		...staleness,
		...comparison.findings,
		...auditErrorCodes(input.document, input.knownErrorCodes),
		...auditScopes(input.document, input.toggleScopes, input.canonicalScopes),
	].sort(compareFindings);

	const notes: AuditNote[] = [];
	if (comparison.status === 'no_baseline') {
		notes.push(noBaselineNote(input.artifactPath));
	}
	if (comparison.status === 'skipped_version_change') {
		notes.push(versionChangeNote(comparison.baselineVersion, comparison.documentVersion));
	}

	const checks = CONTRACT_CHECKS.map((check) => {
		const own = findings.filter((finding) => finding.check === check);
		return { check, ok: own.length === 0, findings: own.length };
	});

	return {
		status: findings.length === 0 ? 'pass' : 'fail',
		checks,
		findings,
		notes,
	};
}

/**
 * The whole report as text.
 *
 * One header, one line per finding, one line per note. The header carries a
 * per-check tally because "five checks ran" and "which of them failed" are
 * different questions and the answer to the second is the point.
 */
export function formatAuditReport(report: AuditReport): string {
	const tally = report.checks
		.map((outcome) => `${outcome.check}=${outcome.ok ? 'ok' : `${outcome.findings} findings`}`)
		.join(' ');
	const lines = [`contract check: ${report.status.toUpperCase()} ${tally}`];

	for (const finding of report.findings) {
		lines.push(`contract check: [${finding.check}] ${finding.code}: ${finding.detail}`);
	}
	for (const note of report.notes) {
		lines.push(`contract check: [${note.code}] ${note.detail}`);
	}

	return lines.join('\n');
}