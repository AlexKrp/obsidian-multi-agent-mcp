/**
 * The generated contract document.
 *
 * `api/openapi.json` is produced here and nowhere else. Nothing hand-writes it
 * and nothing post-processes it, so the committed bytes are exactly the
 * generator's output and the document can only disagree with the routes if the
 * routes changed. See AGENTS.md, "Two priorities", and docs/architecture.md,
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

import { createApp, type AppServices } from '../adapters/http/app.js';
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
 * The document title: the product name recorded in docs/open-decisions.md under
 * "Identity and platform".
 *
 * A literal rather than an import of `package.json`, because the manifest is
 * release metadata. A title that moved with a release would make the document
 * change without the contract changing, and the checked-in artifact is a
 * baseline the breaking-change checks compare against — it must move only when
 * the contract does.
 */
export const OPENAPI_TITLE = 'Agentic Obsidian API';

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
	const app = createApp(services);

	return app.getOpenAPI31Document(
		{
			openapi: OPENAPI_VERSION,
			info: { title: OPENAPI_TITLE, version: API_VERSION },
		},
		{
			unionPreferredType: 'oneOf',
			sortComponents: 'alphabetically',
		},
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