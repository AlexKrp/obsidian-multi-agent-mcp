/**
 * The HTTP adapter's app assembly.
 *
 * The app is built from injected core services rather than reaching for the
 * plugin, so this module and everything it imports can be bundled, executed, and
 * tested with no Obsidian runtime. That is the same rule `src/core/` follows, and
 * it is what lets the contract document be generated from a command line instead
 * of from inside a running editor.
 *
 * Zero routes, on purpose. `api/openapi.json` ships with `paths: {}`, and the
 * first real route is what proves the generation pipeline end to end. A
 * placeholder would put an invented operation into the committed contract, and
 * the contract is the product — see AGENTS.md, "Two priorities".
 */

import { OpenAPIHono } from '@hono/zod-openapi';

/**
 * The core services the HTTP adapter is assembled from.
 *
 * `Record<string, never>` rather than `interface AppServices {}` because there is
 * nothing to put in an interface yet, and an empty interface also admits `0` and
 * `''` — a mistake this type should not permit. It reads exactly as it is: no
 * service is required yet, and passing one is an error until T11 declares it.
 *
 * It is declared in this task because it is the seam that keeps `obsidian` out of
 * the adapter, and because T11 replaces it rather than changing how the app is
 * built — no call site moves when it lands.
 */
export type AppServices = Record<string, never>;

/**
 * Build the `/v1` app.
 *
 * `services` is accepted and not yet read, because the first route has not
 * arrived to read it. It stays a parameter rather than being dropped so the
 * signature is already the one T11 needs.
 *
 * The middleware chain is also empty. Its order is not an implementation detail
 * when it arrives — transport, then auth, then feature gate, then scope, because
 * each step's remedy belongs to a different actor (docs/open-decisions.md,
 * "Check order").
 */
export function createApp(services: AppServices): OpenAPIHono {
	return new OpenAPIHono();
}