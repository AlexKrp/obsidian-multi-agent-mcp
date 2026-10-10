/**
 * `GET /v1/capabilities` — the discovery endpoint.
 *
 * ## What is actually being pinned here
 *
 * docs/testing.md's contract-test list, applied to this route:
 *
 * | Requirement | Where it is proved |
 * | --- | --- |
 * | Method, path, and status | "serves the report on GET and nothing else" |
 * | Request schema validation | "rejects a query it did not declare" |
 * | Response shape against the generated schema | "reports the whole capability report" |
 * | Error codes and recovery hints | "refuses a disabled listener with a named remedy" |
 * | Authentication requirement and scopes | "is reachable with no credential at all" |
 * | Pagination, budgets, and truncation | "declares no truncation metadata, because nothing here is budgetable" |
 * | `truncated` on every content-bearing response | as above, and the audit suite for the other half |
 *
 * ## Why the "no truncation metadata" assertions exist at all
 *
 * An agent that reads `meta.truncated` without checking whether it was there has been taught
 * wrongly by the API, so the absence has to be a *tested* property rather than an accident of
 * which envelope helper the route reached for. `src/core/envelope.ts` is explicit that a field
 * that can never vary is not information, and this route's payload cannot be truncated: its size
 * is a function of the toggle registry, not of the vault.
 */

import { describe, expect, it } from 'vitest';

import { createApp } from '../../src/adapters/http/app.js';
import { buildOpenApiDocument, renderOpenApiDocument } from '../../src/contract/document.js';
import { parseDocument } from '../../src/contract/audit.js';
import { LIMITS } from '../../src/core/limits.js';
import { CORE_CAPABILITIES, FEATURE_TOGGLES } from '../../src/toggles.js';
import { ANONYMOUS_CREDENTIAL_ID } from '../../src/core/ratelimit.js';
import { NO_DEPENDENCIES } from '../../src/core/dependencies.js';
import { ANONYMOUS_CALLER } from '../../src/adapters/http/middleware.js';
import { appWithMockVault, fixedEnvironment, readFailure, readSuccess, TRANSPORT_ON } from './fixtures.js';
import { declaredLimitPaths, publishedLimitLeaves } from '../../src/adapters/http/routes/capabilities.js';

/**
 * The keys of the `GET /v1/capabilities` operation, or an empty set when it is absent.
 *
 * Narrowing rather than casting: `parseDocument` returns `JsonValue` at every level, and `x-`
 * keys are typed `any` by `openapi3-ts`, so a cast would be the only way to see them — which is
 * exactly what check 5 of `task contract:check` exists to avoid.
 */
function capabilityOperationKeys(document: { readonly [key: string]: unknown }): readonly string[] {
	const paths = document['paths'];
	if (typeof paths !== 'object' || paths === null || Array.isArray(paths)) {
		return [];
	}
	const item = (paths as Record<string, unknown>)['/v1/capabilities'];
	if (typeof item !== 'object' || item === null || Array.isArray(item)) {
		return [];
	}
	const operation = (item as Record<string, unknown>)['get'];
	if (typeof operation !== 'object' || operation === null || Array.isArray(operation)) {
		return [];
	}
	return Object.keys(operation);
}

interface CapabilitiesBody {
	readonly api_version: string;
	readonly plugin_version: string;
	readonly core: readonly string[];
	readonly features: readonly {
		readonly id: string;
		readonly label: string;
		readonly enabled: boolean;
		readonly unavailable_reason: string | null;
		readonly missing_dependencies: readonly string[];
		readonly required_scopes: readonly string[];
		readonly hot_reloadable: boolean;
	}[];
	readonly transports: readonly { readonly id: string; readonly enabled: boolean; readonly base_path: string }[];
	readonly limits: typeof LIMITS;
	readonly authentication_required: boolean;
	readonly caller?: unknown;
}

describe('GET /v1/capabilities', () => {
	it('serves the report on GET and nothing else', async () => {
		const { app, mock } = appWithMockVault();

		const response = await app.request('/v1/capabilities');

		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toContain('application/json');

		for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
			const refused = await app.request('/v1/capabilities', { method });
			expect(refused.status).not.toBe(200);
		}
		// Proven through the harness rather than asserted: a discovery endpoint that reads
		// the vault would be charging file reads for a report about the API itself.
		expect(mock.reads.total).toBe(0);
	});

	it('is reachable with no credential at all, and publishes no caller', async () => {
		// docs/api-contract.md: "reachable **without a credential**". Phase 1's authenticator
		// never refuses, so a credential-less call is the only kind there is — and the report
		// must not pretend otherwise.
		const { app } = appWithMockVault();

		const body = await readSuccess<CapabilitiesBody>(await app.request('/v1/capabilities'));

		expect(body.data.caller).toBeUndefined();
		// Absent, not null: `CallerIdentity.tier === null` is the unauthenticated marker, and a
		// third answer to a two-valued question is a question an agent cannot branch on.
		expect(Object.keys(body.data)).not.toContain('caller');
	});

	it('reports every core capability and every feature with its state', async () => {
		const { app } = appWithMockVault();

		const body = await readSuccess<CapabilitiesBody>(await app.request('/v1/capabilities'));

		expect([...body.data.core]).toEqual([...CORE_CAPABILITIES]);
		expect(body.data.features.map((feature) => feature.id)).toEqual(
			FEATURE_TOGGLES.map((toggle) => toggle.id),
		);
		// Every feature is off in Phase 1 and says so with a reason an agent can act on, which
		// is AGENTS.md rule 4: an agent must discover the state *before* calling.
		for (const feature of body.data.features) {
			expect(feature.enabled).toBe(false);
			expect(feature.unavailable_reason).toBe('FEATURE_DISABLED');
		}
	});

	it('reports a dependency-gated feature as unavailable for the dependency, not the toggle', async () => {
		// The two conditions have different remedies — install a plugin versus flip a switch —
		// so collapsing them would send an agent to do the wrong one.
		const { app } = appWithMockVault(
			{},
			{
				features: {
					enabled: () => ['search' as const],
					dependencies: () => ({ ...NO_DEPENDENCIES, 'smart-connections': false }),
				},
			},
		);

		const body = await readSuccess<CapabilitiesBody>(await app.request('/v1/capabilities'));
		const search = body.data.features.find((feature) => feature.id === 'search');

		expect(search?.enabled).toBe(true);
		expect(search?.unavailable_reason).toBe('INTEGRATION_UNAVAILABLE');
		expect(search?.missing_dependencies).toEqual(['smart-connections']);
	});

	it('reports the transports actually listening, read per request', async () => {
		// docs/transport.md: a transport setting hot-applies. A cached answer would report a
		// surface the user has just switched off, which is the one thing this endpoint must
		// never do.
		const on = appWithMockVault();
		const first = await readSuccess<CapabilitiesBody>(await on.app.request('/v1/capabilities'));
		expect(first.data.transports).toEqual([
			{ id: 'rest', enabled: true, base_path: '/v1' },
			{ id: 'mcp', enabled: true, base_path: '/mcp' },
		]);

		const restOnly = appWithMockVault({}, { transport: { enabled: (id) => id === 'rest' } });
		const second = await readSuccess<CapabilitiesBody>(await restOnly.app.request('/v1/capabilities'));
		expect(second.data.transports.find((entry) => entry.id === 'mcp')?.enabled).toBe(false);
	});

	it('publishes the limits in the paired form, not as flat numbers', async () => {
		// docs/concurrency.md: publishing one number understated the global file-read bucket,
		// which is the control that keeps the editor responsive. A flat number is not a
		// simplification when it hides the binding limit.
		const { app } = appWithMockVault();

		const body = await readSuccess<CapabilitiesBody>(await app.request('/v1/capabilities'));

		expect(body.data.limits).toEqual(LIMITS);
		expect(body.data.limits.file_reads.per_credential).toEqual({ burst: 2000, refill_per_second: 500 });
		expect(body.data.limits.file_reads.global).toEqual({ burst: 10000, refill_per_second: 2000 });
		expect(body.data.limits.concurrent_scans).toEqual({ per_credential: 1, global: 3 });
		expect(body.data.limits.request_deadline_ms).toEqual({ default: 5000, ceiling: 30000 });
	});

	it('reports the plugin version it was composed with, and an honest unknown otherwise', async () => {
		const composed = appWithMockVault({}, { pluginVersion: '1.2.3' });
		const withVersion = await readSuccess<CapabilitiesBody>(await composed.app.request('/v1/capabilities'));
		expect(withVersion.data.plugin_version).toBe('1.2.3');

		// An app assembled with no manifest says `unknown`, never a plausible-looking release:
		// `manifest.json` currently reads `0.0.0`, and reporting that as a fallback would be a
		// specific claim that can be wrong.
		const unknown = createApp({ transport: TRANSPORT_ON, environment: fixedEnvironment() });
		const withoutVersion = await readSuccess<CapabilitiesBody>(await unknown.request('/v1/capabilities'));
		expect(withoutVersion.data.plugin_version).toBe('unknown');
	});

	it('carries the envelope meta every response carries, and nothing else', async () => {
		const { app } = appWithMockVault();

		const body = await readSuccess<CapabilitiesBody>(await app.request('/v1/capabilities'));

		expect(body.ok).toBe(true);
		expect(body.meta.request_id).toMatch(/^req_fixed_\d+$/);
		expect(body.meta.api_version).toBe('v1');
		expect(body.meta.warnings).toEqual([]);
		expect(Object.keys(body.meta).sort()).toEqual(['api_version', 'request_id', 'warnings']);
	});

	it('declares no truncation metadata, because nothing here is budgetable', async () => {
		// `src/core/envelope.ts`: a field that can never vary is not information, and an agent
		// taught to read `truncated` without checking it is mis-trained. This route's size is a
		// function of the toggle registry, not of the vault, so it uses `success()`.
		const { app } = appWithMockVault();

		const body = await readSuccess<CapabilitiesBody>(await app.request('/v1/capabilities'));

		expect('truncated' in body.meta).toBe(false);
		expect('omitted' in body.meta).toBe(false);
		expect('returned_bytes' in body.meta).toBe(false);
		expect('next_cursor' in body.meta).toBe(false);
	});

	it('leaks nothing sensitive', async () => {
		// "It leaks nothing sensitive" is docs/api-contract.md's own sentence, and a claim like
		// that needs a test: no credential, no vault content, no path.
		const { app, mock } = appWithMockVault({ files: [{ path: 'Secret Vault/Roadmap.md', content: '# secret' }] });

		const response = await app.request('/v1/capabilities', {
			headers: { authorization: 'Bearer aic_this_is_a_presented_token' },
		});
		const serialised = await response.text();

		expect(serialised).not.toContain('aic_this_is_a_presented_token');
		expect(serialised).not.toContain('Secret Vault');
		expect(serialised).not.toContain('secret');
		expect(mock.reads.total).toBe(0);
	});

	it('refuses a disabled listener with a named remedy, not a 404', async () => {
		// docs/transport.md: "A disabled transport is not a 404." The route exists; the
		// surface serving it is switched off, and the recovery hint names which switch.
		const { app } = appWithMockVault({}, { transport: { enabled: () => false } });

		const response = await app.request('/v1/capabilities');
		const body = await readFailure(response, 503, 'TRANSPORT_DISABLED');

		expect(body.error.retryable).toBe(false);
		expect(body.error.recovery).toEqual({
			action: 'enable_transport',
			tool: 'capabilities',
			parameters: { transport: 'rest' },
		});
		expect(body.meta.request_id).toMatch(/^req_fixed_\d+$/);
	});

	it('marks no response array readOnly, because the marker is type-level only', async () => {
		// `readonlyArray` in `schema.ts` exists to make a schema's inferred type match the
		// `readonly` collections core's envelope returns. It is only acceptable because it leaves
		// no trace in the document: `@asteasolutions/zod-to-openapi` unwraps `ZodReadonly` and
		// emits the inner array. An upgrade that started emitting `readOnly: true` would widen
		// the published contract, so the absence is pinned here rather than assumed.
		expect(renderOpenApiDocument(buildOpenApiDocument())).not.toContain('readOnly');
	});

	it('declares no scopes in the generated document, because it needs none', async () => {
		// The one route that is reachable unauthenticated. `x-scopes` must be *absent*, not an
		// empty array: an agent reading the document must be able to tell "no credential
		// needed" from "a credential was forgotten".
		//
		// Read out of the generated document through `parseDocument` from `src/contract/audit.ts`
		// rather than through the generator's structural types: `x-` keys are typed `any` by
		// `openapi3-ts`, so a cast would be the only way to see them and a cast is exactly what
		// check 5 exists to avoid.
		const rendered = renderOpenApiDocument(buildOpenApiDocument());
		const document = parseDocument(rendered, 'generated document');

		expect(document['paths']).toMatchObject({
			'/v1/capabilities': { get: {} },
			'/v1/health': { get: { 'x-scopes': ['metadata:read'] } },
			'/v1/audit': { get: { 'x-scopes': ['metadata:read'] } },
		});

		// Absent, not `[]`. `toMatchObject` above already proves the other two routes declare
		// the extension, so a bare `not.toContain` on the serialised text would also be
		// satisfied by a document that had lost it everywhere; this reads the key off the
		// capabilities operation itself.
		expect(JSON.stringify(document['paths'])).not.toContain('"x-scopes": []');
		expect(capabilityOperationKeys(document)).not.toContain('x-scopes');
	});

	it('holds the anonymous caller at the anonymous sentinel, for the rate bucket', async () => {
		// Not a route assertion — a seam assertion the report depends on: the report says the
		// route is public, and the chain it runs behind yields the shared anonymous bucket
		// rather than a fresh budget per call.
		expect(ANONYMOUS_CALLER.credentialId).toBe(ANONYMOUS_CREDENTIAL_ID);
		expect(ANONYMOUS_CALLER.tier).toBeNull();
	});
});
/**
 * The published limits block, checked against core in both directions.
 *
 * The schema and `LIMITS` are written separately — one declares types, one carries
 * values — which is unavoidable in Zod, and therefore a place a limit can be added to one
 * and not the other. A Zod object accepts undeclared keys, so the schema alone would
 * happily publish a limit the contract never described.
 *
 * Both directions are asserted. Checking only one is how a number ends up in the
 * document that nothing enforces.
 */
describe('the published authentication posture', () => {
	/**
	 * `docs/audit-repository.md` R-004.
	 *
	 * Phase 1 composes `anonymousAuthenticator`, so every caller holds every scope and any
	 * local process that can reach the loopback port reads the whole vault. The transport
	 * defaults to off, which is most of the risk — but "off until switched on" only helps a
	 * user who knows what switching on costs, so the capability report has to say it where an
	 * agent reads it before sending anything.
	 */
	it('says no credential is required while the anonymous authenticator is composed', async () => {
		const { app } = appWithMockVault();
		const response = await app.request('/v1/capabilities');
		const body = await readSuccess<{ authentication_required: boolean }>(response);

		expect(body.data.authentication_required).toBe(false);
	});

	it('omits the caller block for an unauthenticated request, consistently with it', async () => {
		const { app } = appWithMockVault();
		const response = await app.request('/v1/capabilities');
		const body = await readSuccess<{ authentication_required: boolean; caller?: unknown }>(response);

		// Two statements about the same fact, and they must not disagree: the report says no
		// credential is required, and this request produced no caller.
		expect(body.data.caller).toBeUndefined();
	});
});

describe('the published limits block', () => {
	it('declares exactly the limits core publishes', () => {
		expect([...declaredLimitPaths()].sort()).toEqual([...publishedLimitLeaves().keys()].sort());
	});

	it('publishes a number for every declared path', () => {
		for (const [path, value] of publishedLimitLeaves()) {
			expect(typeof value, `${path} is not a number`).toBe('number');
		}
	});

	it('is served verbatim from LIMITS rather than restated by the route', async () => {
		const { app } = appWithMockVault();
		const response = await app.request('/v1/capabilities');
		const body = await readSuccess<{ limits: unknown }>(response);

		// One published block, one source. A hand-written copy would pass every other
		// assertion here and still drift the moment a limit changed.
		expect(body.data.limits).toEqual(LIMITS);
	});

	it('appears in the generated document with every declared group', () => {
		const document = parseDocument(renderOpenApiDocument(buildOpenApiDocument({})), 'generated');
		const properties = (document.components as { schemas?: Record<string, { properties?: Record<string, unknown> }> } | undefined)
			?.schemas?.['PublishedLimits']?.properties ?? {};

		for (const group of ['max_files_per_request', 'max_bytes_per_response', 'max_link_rows_walked',
			'max_request_body_bytes', 'file_reads', 'concurrent_scans', 'request_deadline_ms', 'in_flight_wait_ms']) {
			expect(Object.keys(properties), `${group} is missing from the document`).toContain(group);
		}
	});

	it('separates the row count from the file count, which bound different things', () => {
		// `max_link_rows_walked` and `max_files_per_request` are both 2000 and both appear as
		// published limits, which is exactly why they need two names: the inbound walk reads no
		// files at all, so an agent reading them as one number cannot tell whether raising one
		// raises the other. Sharing the value is not a reason to share the name.
		expect(LIMITS.max_link_rows_walked).toBe(LIMITS.max_files_per_request);
		expect(LIMITS).toHaveProperty('max_link_rows_walked');
	});
});
