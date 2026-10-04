/**
 * `GET /v1/health` — cheap liveness, and nothing that could fail for the wrong reason.
 *
 * ## What "cheap" has to mean here
 *
 * A health check that reads the vault is a health check that can fail for the wrong
 * reason: a slow disk, a large vault, or a metadata cache mid-rebuild would all
 * report the API as down while it is answering every other request perfectly. So
 * every field here is a counter or a setting:
 *
 * | Field | Where it comes from | What it can cost |
 * | --- | --- | --- |
 * | `status` | a literal | nothing |
 * | `started_at` | the injected clock, once per app | one clock read |
 * | `uptime_ms` | the difference of two clock readings | one clock read |
 * | `transports` | the transport seam | two booleans |
 * | `in_flight_scans` | `RuntimeStatus` | one number |
 * | `vault_revision` | `RuntimeStatus` | one number |
 *
 * Nothing here touches `VaultPorts`, and a test asserts the app serves this route
 * with **no vault composed at all** — the strongest available proof that the path
 * from request to response contains no vault read.
 *
 * ## Why the start time is lazy
 *
 * `createApp` may not read a clock: a clock read during assembly is exactly the
 * installation-dependent input `src/contract/document.ts` forbids, and
 * `tests/unit/middleware.test.ts` proves `createApp` does not do it by handing it
 * services whose `now` throws. So the reading is taken on the **first request that
 * asks**, memoised in the closure `registerHealth` creates. The consequence is
 * honest and worth stating: `uptime_ms` is measured from the first health check,
 * not from plugin load, so it is `0` on the first response.
 *
 * Per app, not per module: a module-level memo would be shared by every app in the
 * process, so two tests — or a test and the plugin — would report each other's
 * uptime. The closure is the same argument `CheckChain.begunByRequest` makes for
 * its own per-request state.
 *
 * ## `success`, not `successContent`
 *
 * Nothing here can be truncated by a budget: the response is six fields whose size
 * does not depend on the vault. Declaring `truncated: false` would be a field that
 * can never vary, and a field that cannot vary teaches an agent to read it without
 * checking whether it was there. See `src/types.ts`, `ContentMeta`.
 */

import { createRoute, z } from '@hono/zod-openapi';

import { success } from '../../../core/envelope.js';
import { scopeExtension } from '../../../core/auth/scopes.js';
import type { ResolvedAppServices } from '../app.js';
import { errorRefusal, jsonBody, readonlyArray, successEnvelope } from '../schema.js';
import { guardFor, routeRequirement, type RouteMount } from './mount.js';

/* ------------------------------------------------------------------------- *
 * Schema
 * ------------------------------------------------------------------------- */

/**
 * One listening surface.
 *
 * The same shape `GET /v1/capabilities` publishes, deliberately: an agent that has
 * discovered the API has one concept of "the REST transport is on", and two
 * spellings of it would be one more thing to get wrong. `transportSchema` is not
 * imported from the capabilities route because a component registered twice under
 * two names is a component an agent cannot choose between — the shared schema
 * belongs in `schema.ts` if a fourth route needs it.
 */
const healthTransportSchema = z
	.object({
		id: z.string().openapi({ example: 'rest' }),
		enabled: z.boolean(),
		base_path: z.string().openapi({ example: '/v1' }),
	})
	.openapi('HealthTransport');

/**
 * The body.
 *
 * `status` is the literal `'ok'` rather than an enum. It is declared this way
 * because the honest value is "the app answered", and widening it to
 * `'degraded'` later is an additive change — while narrowing the enum now to
 * include a state nothing can produce would document a condition that cannot
 * occur.
 */
const healthSchema = z
	.object({
		status: z.literal('ok'),
		/** Epoch milliseconds of the first request this app served. */
		started_at: z.number().int(),
		uptime_ms: z.number().int().nonnegative(),
		transports: readonlyArray(healthTransportSchema),
		/** Scans holding an in-flight slot, across every credential. */
		in_flight_scans: z.number().int().nonnegative(),
		/** The monotonic counter search results are cached against. */
		vault_revision: z.number().int().nonnegative(),
	})
	.openapi('Health');

/**
 * The route.
 *
 * ## Declared scopes — REPORTED as an inference
 *
 * No document names a scope for this route. It is **not** public — docs/credentials.md
 * and docs/api-contract.md single out `GET /v1/capabilities` as reachable without a
 * credential and name no other route, so treating health as public too would be
 * improvising. `metadata:read` is the closest fit in `src/core/auth/scopes.ts`: the
 * response is operational metadata and nothing more, it exposes no vault content and
 * no path, and that scope is what `src/core/auth/scopes.ts` records as the core
 * routes' non-`vault:` scope. **If the intended answer is that health is public, the
 * fix is to remove this extension and the check chain's scope, not to change the
 * scope.**
 *
 * ## Declared error responses
 *
 * 503 for a switched-off listener, as everywhere. 500 for a fault on this side. No
 * 401/403 in Phase 1 for the same reason the capabilities route declares none: the
 * chain cannot refuse, so declaring it would be a claim the build cannot honour.
 */
export const route = createRoute({
	method: 'get',
	path: '/v1/health',
	operationId: 'read_health',
	tags: ['health'],
	summary: 'Report that the API is answering, and what it is currently doing.',
	description:
		'Costs no file reads and no vault scan: every field is a counter or a setting. Safe to poll, ' +
		'and safe to treat as the liveness signal, because it cannot fail for a reason unrelated to ' +
		'the API itself.',
	...scopeExtension('metadata:read'),
	responses: {
		200: {
			description: 'The API is answering.',
			...jsonBody(successEnvelope(healthSchema, 'HealthResponse')),
		},
		503: errorRefusal(503, ['TRANSPORT_DISABLED'], 'The REST listener is switched off.'),
		500: errorRefusal(500, ['INTERNAL_ERROR'], 'A fault on this side.'),
	},
});

/* ------------------------------------------------------------------------- *
 * Mounting
 * ------------------------------------------------------------------------- */

/**
 * Register the route.
 *
 * The `startedAt` cell is created here, once per app, and closed over by the
 * handler. `number | null` rather than `0` because `0` is a legitimate epoch and a
 * truthiness test on it would silently re-take the reading forever.
 */
export function registerHealth(mount: RouteMount, services: ResolvedAppServices): void {
	const startedAt: { value: number | null } = { value: null };

	mount.app.openapi(
		{
			...route,
			middleware: guardFor(
				mount.chain,
				routeRequirement('metadata:read'),
				mount.journal,
				mount.environment,
				'read_health',
			),
		},
		(c) => {
			const now = mount.environment.now();
			startedAt.value ??= now;

			const caller = c.get('caller');
			return c.json(
				success(
					{
						status: 'ok' as const,
						started_at: startedAt.value,
						uptime_ms: Math.max(0, now - startedAt.value),
						transports: [
							{ id: 'rest' as const, enabled: services.transport.enabled('rest'), base_path: '/v1' },
							{ id: 'mcp' as const, enabled: services.transport.enabled('mcp'), base_path: '/mcp' },
						],
						in_flight_scans: services.runtime.inFlightScans(),
						vault_revision: services.runtime.vaultRevision(),
					},
					caller.envelope,
				),
				200,
			);
		},
	);
}