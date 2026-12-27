/**
 * The generated contract document.
 *
 * `api/openapi.json` is produced here and nowhere else. Nothing hand-writes it
 * and nothing post-processes it, so the committed bytes are exactly the
 * generator's output and the document can only disagree with the routes if the
 * routes changed. See AGENTS.md, "Two priorities", and docs/internal/architecture.md,
 * "Contract generation".
 *
 * **Byte-stability is the load-bearing property.** `api:spec:check` regenerates
 * and compares bytes, so a timestamp, a generated id, or a key ordered by
 * insertion rather than by name would fail the gate on every run for no reason.
 * Three things hold it up, and each is load-bearing:
 *
 * 1. Nothing here reads the clock, the environment, the vault, or a random
 *    source. The document is a pure function of the routes registered on the app.
 * 2. `sortComponents: 'alphabetically'` orders `components` by name, so the
 *    output depends on the *set* of components rather than on module evaluation
 *    order — an incidental property of the import graph, not of the contract.
 * 3. `API_VERSION` is a constant in `src/types.ts`, not a literal repeated here,
 *    so the document cannot claim a version the code does not speak.
 */

import type { OpenAPIHono } from '@hono/zod-openapi';

import { BEARER_SCHEME, createApp, type AppServices } from '../adapters/http/app.js';
import { API_VERSION } from '../types.js';

/**
 * The generated OpenAPI 3.1 document.
 *
 * Taken from the generator's own signature rather than imported from
 * `openapi3-ts`, which `@hono/zod-openapi` depends on transitively. Naming a
 * package this project does not declare would tie the build to a version range
 * nobody chose here, and an undeclared dependency — even a type-only one — is a
 * dependency that can disappear on any bump.
 */
export type OpenApiDocument = ReturnType<OpenAPIHono['getOpenAPI31Document']>;

/**
 * The OpenAPI version this build publishes.
 *
 * 3.1 rather than 3.0: the contract is JSON Schema, so `const` and
 * `examples` survive into the document and clients validate against the same
 * schemas the routes are built from.
 */
export const OPENAPI_VERSION = '3.1.0';

/**
 * The document title: the product name recorded in docs/internal/open-decisions.md under
 * "Identity and platform".
 *
 * A literal rather than an import of `package.json`, because the manifest is
 * release metadata. A title that moved with a release would make the document
 * change without the contract changing, and the checked-in artifact is a
 * baseline the breaking-change checks compare against — it must move only when
 * the contract does.
 */
export const OPENAPI_TITLE = 'Multi-Agent MCP';

/**
 * Build the document from the registered routes.
 *
 * Every route must be registered regardless of whether its feature toggle is on.
 * The document describes the contract, not one deployment: a toggle that hides a
 * route from the document would let `/v1/search/semantic` look nonexistent when
 * the correct answer is `FEATURE_DISABLED`. The same reasoning is why the
 * injected services must not reach a byte of the output — if a future route read
 * a service at registration time, the committed artifact would stop being
 * reproducible across installations.
 */
export function buildOpenApiDocument(services: AppServices = {}): OpenApiDocument {
	return buildContract(services).document;
}

/** A route Hono knows about, independent of whether the document describes it. */
export interface RegisteredRoute {
	readonly method: string;
	readonly path: string;
}

/**
 * The document and the app's own route table, from one app.
 *
 * Two functions that each built an app would compare two apps, and a check that
 * compares the document against a *different* app's routes is not the check it
 * claims to be. One app, both views.
 *
 * The route table is needed because a route added through `app.get(...)` rather
 * than `app.openapi(...)` is real, reachable, and absent from the document — the
 * route table is the only place in the system that knows it exists.
 */
export interface Contract {
	readonly document: OpenApiDocument;
	readonly routes: readonly RegisteredRoute[];
}

/**
 * Build both views of the contract from a single app.
 *
 * Byte-stable for the same reason the document is: `registeredRoutes` sorts and
 * de-duplicates, so the report of a given app is identical on every run and can be
 * asserted in a test rather than eyeballed. Hono's table can hold the same
 * `METHOD path` more than once — `@hono/zod-openapi` registers a schema'd route
 * through more than one path — and a de-duplicated list is the honest answer to
 * "which routes does this app serve".
 */
export function buildContract(services: AppServices = {}): Contract {
	const app = createApp(services);
	const document = app.getOpenAPI31Document(
		{
			openapi: OPENAPI_VERSION,
			info: { title: OPENAPI_TITLE, version: API_VERSION },
			security: [{ [BEARER_SCHEME]: [] }],
		},
		{
			unionPreferredType: 'oneOf',
			sortComponents: 'alphabetically',
		},
	);

	allowNullTwice(document);
	return { document, routes: registeredRoutes(app) };
}

/**
 * Turn "exactly one of this reference or null" into "any of".
 *
 * The generator always writes `oneOf` there. A property may itself be null, so null matched twice and clients that
 * check the schema refused every note with an empty property.
 */
function allowNullTwice(node: unknown): void {
	if (typeof node !== 'object' || node === null) {
		return;
	}
	const schema = node as Record<string, unknown>;
	const branches = schema['oneOf'] as readonly Record<string, unknown>[] | undefined;
	if (branches?.length === 2 && branches[0]?.['$ref'] !== undefined && branches[1]?.['type'] === 'null') {
		schema['anyOf'] = branches;
		delete schema['oneOf'];
	}
	Object.values(schema).forEach(allowNullTwice);
}

/**
 * The app's routes as `METHOD path`, sorted and de-duplicated.
 *
 * Hono stores a route as a `basePath` plus a `path`, and a mounted sub-app
 * contributes a `basePath` that already ends in `/`, so the two are joined without
 * doubling the slash. The comparison against the document is on method and path
 * together: a path that lost its `POST` while keeping its `GET` is a removed
 * operation, not a path that still exists.
 */
function registeredRoutes(app: OpenAPIHono): readonly RegisteredRoute[] {
	const routes = new Map<string, RegisteredRoute>();

	for (const route of app.routes) {
		const base = route.basePath.endsWith('/') ? route.basePath.slice(0, -1) : route.basePath;
		const method = route.method.toUpperCase();
		const path = `${base}${route.path}`;
		routes.set(`${method} ${path}`, { method, path });
	}

	return [...routes.values()].sort((left, right) =>
		`${left.method} ${left.path}`.localeCompare(`${right.method} ${right.path}`),
	);
}

/**
 * Serialise the document exactly as it is committed.
 *
 * Two-space indent and one trailing newline, and nothing else: no reordering, no
 * key stripping, no pretty-printer run afterwards. Any post-processing would be a
 * second definition of the artifact that `api:spec:check` does not compare, which
 * is exactly the drift the check exists to prevent.
 */
export function renderOpenApiDocument(document: OpenApiDocument): string {
	return `${JSON.stringify(document, null, 2)}\n`;
}