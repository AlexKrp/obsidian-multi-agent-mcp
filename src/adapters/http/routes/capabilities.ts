/**
 * `GET /v1/capabilities` — the discovery endpoint.
 *
 * ## The one route an agent calls before it knows anything
 *
 * docs/internal/api-contract.md: "reachable **without a credential** and reports core
 * capabilities, feature availability with reasons, transports, and limits. It
 * leaks nothing sensitive." So it declares no scopes, publishes no `caller` unless
 * the caller is authenticated, and returns every feature with its state and the
 * reason it is unavailable. An agent must be able to find out that a thing is
 * switched off *before* calling it, not after a confusing failure — that is
 * AGENTS.md rule 4 of "Core + N features", and it is why this endpoint is core and
 * ungated.
 *
 * ## Registered unconditionally
 *
 * The route is registered whatever the toggle state is, and
 * `src/contract/document.ts` says the same thing about the document. A discovery
 * endpoint that vanished when a feature was off would be the one endpoint an agent
 * could not use to find that out.
 *
 * ## Why part of the assembly is here and not in core — REPORTED
 *
 * `buildCapabilityReport` in `src/core/capabilities/service.ts` owns the half that
 * is a pure function of injected state: `api_version`, `plugin_version`, `core`,
 * and `features`. It cannot express `transports` or `limits`, because the first
 * needs the transport seam and the second is `LIMITS` verbatim. `src/core/**` was
 * out of scope for this task, so the two blocks are assembled here.
 *
 * **What should move to core, and why it is not a style preference:**
 *
 * - `limits` is `LIMITS` spread by hand. That is one published block in two
 *   places, and `src/core/limits.ts` opens by saying a limit stated twice is a
 *   limit that will eventually disagree with itself. It should be
 *   `describeLimits(): PublishedLimits` in `src/core/limits.ts`, returning the
 *   frozen object itself so there is no second declaration to edit.
 * - `transports` is the same argument from the other side: the MCP adapter must
 *   report the same surfaces, and a capability report that differs by transport is
 *   exactly the "HTTP and MCP cannot disagree" failure AGENTS.md forbids. It
 *   belongs beside the capability report in core, taking the transport seam as an
 *   input.
 *
 * Until then, one implementation exists here rather than two, which is the best of
 * the available answers — but it is an answer that has to be moved.
 *
 * ## The transport ids diverge from the documentation — REPORTED
 *
 * docs/internal/api-contract.md's example shows `{"id": "http", "enabled": true, "base_path":
 * "/v1"}`; `TransportId` in `middleware.ts` is `'rest' | 'mcp'`, and the
 * `enable_transport` recovery hint the chain already emits carries `'rest'`. This
 * route reports `rest`, because inventing a second vocabulary here would make the
 * capability report and the recovery hint of the very refusal it helps an agent
 * recover from use different names for the same surface. The documents should be
 * corrected to `rest`; the code should not be bent to match an example.
 */

import { createRoute, z } from '@hono/zod-openapi';

import { buildCapabilityReport } from '../../../core/capabilities/service.js';
import { success } from '../../../core/envelope.js';
import { LIMITS } from '../../../core/limits.js';
import type { CallerState } from '../middleware.js';
import type { ResolvedAppServices } from '../app.js';
import { anonymousAuthenticator, SESSION_NOT_LIVE } from '../middleware.js';
import { errorRefusal, jsonBody, readonlyArray, successEnvelope } from '../schema.js';
import { coreRouteRequirement, guardFor, type RouteMount } from './mount.js';

/* ------------------------------------------------------------------------- *
 * Schema
 * ------------------------------------------------------------------------- */

/**
 * One surface the API is served on.
 *
 * `base_path` is the prefix the transport answers under, so an agent can compose
 * the URL itself rather than hard-coding it: docs/internal/transport.md serves `/v1` and
 * `/mcp` from one listener.
 */
const transportSchema = z
	.object({
		id: z.string().openapi({ example: 'rest' }),
		enabled: z.boolean(),
		base_path: z.string().openapi({ example: '/v1' }),
	})
	.openapi('Transport');

/**
 * The published limits, in the paired form.
 *
 * `LIMITS` supplies the values and this schema supplies the types, and a test asserts
 * the two agree field for field. That pairing is deliberate: writing the numbers here
 * too would be a second source for the same fact, and writing the schema nowhere would
 * let a limit change without appearing in the contract.
 *
 * A Zod object with `additionalProperties` unset accepts keys the schema does not
 * declare, so the parity test below is what actually catches a limit added to core and
 * not to the document — the schema alone would pass it straight through.
 *
 * The `per_credential`/`global` pairs are not a simplification that could be flattened:
 * docs/internal/concurrency.md is explicit that publishing one number understates the global
 * file-read bucket, which is the control that keeps the editor responsive, and
 * `src/core/limits.ts` records the same contradiction in the documents it grew out of.
 */
const publishedLimitsSchema = z
	.object({
		max_files_per_request: z.number().int(),
		max_bytes_per_response: z.number().int(),
		max_link_rows_walked: z.number().int(),
		max_request_body_bytes: z.number().int(),
		max_change_body_bytes: z.number().int(),
		file_reads: z.object({
			per_credential: z.object({ burst: z.number().int(), refill_per_second: z.number().int() }),
			global: z.object({ burst: z.number().int(), refill_per_second: z.number().int() }),
		}),
		concurrent_scans: z.object({ per_credential: z.number().int(), global: z.number().int() }),
		request_deadline_ms: z.object({ default: z.number().int(), ceiling: z.number().int() }),
		in_flight_wait_ms: z.number().int(),
	})
	.openapi('PublishedLimits');

/** The key paths of the published limits, paired with their declared kind. */
const PUBLISHED_LIMIT_SHAPES = [
	['max_files_per_request', 'number'],
	['max_bytes_per_response', 'number'],
	['max_link_rows_walked', 'number'],
	['max_request_body_bytes', 'number'],
	['max_change_body_bytes', 'number'],
	['file_reads.per_credential.burst', 'number'],
	['file_reads.per_credential.refill_per_second', 'number'],
	['file_reads.global.burst', 'number'],
	['file_reads.global.refill_per_second', 'number'],
	['concurrent_scans.per_credential', 'number'],
	['concurrent_scans.global', 'number'],
	['request_deadline_ms.default', 'number'],
	['request_deadline_ms.ceiling', 'number'],
	['in_flight_wait_ms', 'number'],
] as const satisfies readonly (readonly [string, string])[];

/**
 * The leaves of the published block, read from `LIMITS` by path.
 *
 * Exported so `tests/contract/capabilities.test.ts` can compare the shape core
 * publishes against the shape the contract declares, in both directions. Comparing
 * only one direction is how a limit gets added to the document and never enforced.
 */
export function publishedLimitLeaves(): ReadonlyMap<string, number> {
	const leaves = new Map<string, number>();
	for (const [path] of PUBLISHED_LIMIT_SHAPES) {
		const value = path
			.split('.')
			.reduce<unknown>(
				(node, key) => (node === null || typeof node !== 'object' ? undefined : (node as Record<string, unknown>)[key]),
				LIMITS,
			);
		if (typeof value !== 'number') {
			// A published limit that is not a number is not a limit this contract can
			// express, and a silent skip would hide it.
			throw new TypeError(`published limit ${path} is not a number in LIMITS`);
		}
		leaves.set(path, value);
	}
	return leaves;
}

/** The key paths the schema declares, derived from the schema rather than restated. */
export function declaredLimitPaths(): readonly string[] {
	return PUBLISHED_LIMIT_SHAPES.map(([path]) => path);
}

/**
 * One feature and everything an agent needs to decide whether to call it.
 *
 * `required_scopes` is the toggle registry's declaration, validated as a subset of
 * `src/core/auth/scopes.ts` by check 5 of `task contract:check`. It is a plain
 * string array rather than a `Scope` enum because it is core's declaration being
 * reported, not this route asserting its own scopes.
 */
const featureCapabilitySchema = z
	.object({
		id: z.string().openapi({ example: 'search' }),
		label: z.string(),
		description: z.string(),
		enabled: z.boolean(),
		unavailable_reason: z.string().nullable(),
		missing_dependencies: readonlyArray(z.string()),
		required_scopes: readonlyArray(z.string()),
		hot_reloadable: z.boolean(),
	})
	.openapi('FeatureCapability');

/**
 * Who is asking, when anyone is.
 *
 * Optional, and absent rather than null when the request carried no credential:
 * `CallerIdentity.tier === null` **is** the unauthenticated marker, and a
 * `"caller": null` would be a third answer to a question with two. An unusable token gets no
 * block either: discovery must answer, and `authentication_required` says whether it matters. Nor does a
 * session that is not live, which over MCP would otherwise be described with the rights of its role credential.
 */
const callerSchema = z
	.object({
		credential_id: z.string(),
		label: z.string(),
		tier: z.enum(['scoped', 'session']),
		scopes: readonlyArray(z.string()),
		expires_at: z.string().nullable().openapi({
			description: 'ISO 8601, or null when it does not expire. A session\'s moves forward with each request.',
		}),
		folder: z.string().nullable().openapi({ description: 'The only folder this session can change notes in. Null is no limit.' }),
		waiting_for_user: z.boolean().openapi({ description: 'True until the user allows or refuses it to change notes. Until then it only reads.' }),
	})
	.openapi('Caller');

const capabilitiesSchema = z
	.object({
		api_version: z.string(),
		plugin_version: z.string(),
		core: readonlyArray(z.string()),
		features: readonlyArray(featureCapabilitySchema),
		transports: readonlyArray(transportSchema),
		limits: publishedLimitsSchema,
		/**
		 * Whether a caller must present a credential at all.
		 *
		 * `docs/internal/audit-repository.md` R-004. `caller` being absent already tells an agent
		 * *this request* was unauthenticated; this field tells it whether that was a
		 * mistake or the design, which is the question an agent importing this document has
		 * to answer before it sends anything.
		 */
		authentication_required: z.boolean().openapi({
			description:
				'True when every route but this one needs a session, opened with POST /v1/sessions. ' +
				'False when no credential store is composed, which means any local process can read the vault.',
		}),
		caller: callerSchema.optional(),
	})
	.openapi('CapabilityReport');

/**
 * The route.
 *
 * ## No `request`
 *
 * There is no query, no path parameter, and no body, so the key is simply absent.
 * An empty `request: {}` would document nothing and cost a line to say so.
 *
 * ## Declared error responses, and why only these two
 *
 * 503 covers `TRANSPORT_DISABLED`: the route is registered but the listener serving
 * it is switched off, and docs/internal/transport.md fixes that at 503 rather than a 404.
 * 500 covers a fault on this side. 401 and 403 are **not** declared: this route is
 * public and asks for no scope, so it never refuses a caller, whatever token it sent.
 */
export const route = createRoute({
	method: 'get',
	path: '/v1/capabilities',
	operationId: 'read_capabilities',
	tags: ['capabilities'],
	summary: 'Report what this API offers, what is enabled, and what it costs.',
	description:
		'Reachable without a credential. Reports core capabilities, every feature with its state and ' +
		'the reason it is unavailable, the transports actually listening, and the published limits. ' +
		'Leaks nothing sensitive: no credential, no vault content, no path.',
	// This route deliberately does **not** spread `scopeExtension()`. It is reachable
	// unauthenticated, so `x-scopes` is absent from the operation rather than an
	// empty array — docs/internal/api-contract.md, "Required scopes are part of the contract":
	// a route that requires no credential declares nothing. Check 5 of
	// `task contract:check` reads the extension and records in its own header that
	// absence is not a finding, because nothing in a document distinguishes a public
	// route from a forgotten one. Every other route in this adapter does declare.
	security: [],
	responses: {
		200: {
			description: 'The capability report.',
			...jsonBody(successEnvelope(capabilitiesSchema, 'CapabilityResponse')),
		},
		503: errorRefusal(503, ['TRANSPORT_DISABLED'], 'The REST listener is switched off.'),
		500: errorRefusal(500, ['INTERNAL_ERROR'], 'A fault on this side.'),
	},
});

/* ------------------------------------------------------------------------- *
 * Data
 * ------------------------------------------------------------------------- */

/**
 * The transport block.
 *
 * Read per request through the seam rather than from a snapshot, because
 * docs/internal/transport.md is explicit that changing a transport setting takes effect
 * immediately — a cached answer would report a surface the user just switched off.
 *
 * `rest` is reported as the seam says, not as the fact that this response arrived.
 * They agree in a real deployment, and forcing the value would make the endpoint
 * blind to its own listener being turned off, which is the one thing a
 * capability report must not be.
 */
function transportBlock(services: ResolvedAppServices) {
	return [
		{ id: 'rest' as const, enabled: services.transport.enabled('rest'), base_path: '/v1' },
		{ id: 'mcp' as const, enabled: services.transport.enabled('mcp'), base_path: '/mcp' },
	];
}

/**
 * Assemble the report.
 *
 * `caller` is added only when the chain established a tier, and the session named is live. With
 * `exactOptionalPropertyTypes` on, a key present with an `undefined` value is not
 * the same thing to a consumer as an absent key: it serialises, and it shows up in
 * `Object.keys`. So the block is either there or it is not.
 */
function capabilityData(services: ResolvedAppServices, caller: CallerState) {
	const report = buildCapabilityReport({
		enabled: services.features.enabled(),
		dependencies: services.features.dependencies(),
		pluginVersion: services.pluginVersion,
		journalUnavailable: services.changes !== null && services.changes.problem() !== null,
	});

	const base = {
		...report,
		transports: transportBlock(services),
		limits: LIMITS,
		// Derived from the authenticator actually composed, not from a constant: the moment
		// `main.ts` passes a real one this flips on its own, and a test asserting it false
		// today would fail loudly rather than quietly going stale.
		authentication_required: services.auth !== anonymousAuthenticator,
	};

	if (caller.identity.tier === null || caller.identity.sessionEnded === true) {
		return base;
	}
	return {
		...base,
		caller: {
			credential_id: caller.identity.credentialId,
			label: caller.identity.label,
			tier: caller.identity.tier,
			scopes: caller.identity.scopes,
			expires_at: caller.identity.expiresAt === null ? null : new Date(caller.identity.expiresAt).toISOString(),
			folder: caller.identity.limit?.folder ?? null,
			waiting_for_user: caller.identity.limit?.why === 'waiting',
		},
	};
}

/* ------------------------------------------------------------------------- *
 * Mounting
 * ------------------------------------------------------------------------- */

/**
 * Register the route, whatever any toggle says.
 *
 * `coreRouteRequirement()` — a core route is not a toggle, so `feature` stays `null`
 * and the feature step only publishes the gate context.
 */
export function registerCapabilities(mount: RouteMount, services: ResolvedAppServices): void {
	mount.app.openapi(
		{
			...route,
			middleware: guardFor(
				mount.chain,
				{ ...coreRouteRequirement(), credential: 'optional' },
				mount.journal,
				mount.environment,
				'read_capabilities',
			),
		},
		(c) => {
			const caller = c.get('caller');
			const warnings = caller.identity.sessionEnded === true ? [SESSION_NOT_LIVE] : [];
			return c.json(success(capabilityData(services, caller), { ...caller.envelope, warnings }), 200);
		},
	);
}