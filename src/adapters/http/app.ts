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
 *
 * ## Composition here, behaviour in core
 *
 * This file resolves the injected services and builds the request check chain.
 * It decides nothing: whether a feature is on belongs to
 * `src/core/features/gate.ts`, whether a scope is real to
 * `src/core/auth/scopes.ts`, and what a code means on the wire to `errors.ts`.
 * What lives here is the order those things happen in and the shape they are
 * handed in.
 *
 * ## Nothing is read at registration time
 *
 * `resolveAppServices` only chooses which object is which. It never calls a
 * method, never reads a value, and never consults a clock — so `createApp` has no
 * installation-dependent input, and `api/openapi.json` stays byte-identical
 * whichever machine generated it and whichever features that machine has enabled.
 * `tests/unit/middleware.test.ts` proves it by assembling an app from services
 * whose every method throws.
 */

import { OpenAPIHono } from '@hono/zod-openapi';

import { ApiError } from '../../types.js';
import type { VaultPorts } from '../../core/vault/ports.js';
import { errorResponse } from './errors.js';
import {
	anonymousAuthenticator,
	attachCheckChain,
	createCheckChain,
	NO_FEATURES,
	NO_TRANSPORTS,
	systemEnvironment,
	type Authenticator,
	type CheckChain,
	type CheckServices,
	type FeatureState,
	type RequestEnvironment,
	type TransportState,
} from './middleware.js';

/**
 * The core services the HTTP adapter is assembled from.
 *
 * ## Every member is optional, and that is forced rather than chosen
 *
 * `src/contract/document.ts` builds the app as `createApp(services)` with a
 * default of `{}` — the generator has to run with no services, because the
 * generated document must be a pure function of the registered routes and cannot
 * depend on an installation. A required member would make that call a compile
 * error, and `src/contract/` is not this task's to change. So the tolerance lives
 * here, in the outer shape, and `resolveAppServices` turns it back into a total
 * one.
 *
 * ## The defaults are the safe ones
 *
 * No transport listening, no feature enabled, no dependency present, and the
 * anonymous caller. Every one of those is what a user gets before a deliberate
 * act, which is the state this API is designed to fail safe in. An app assembled
 * from `{}` therefore refuses every request with `TRANSPORT_DISABLED` rather than
 * serving an endpoint nobody switched on.
 *
 * `vault` is the exception: it has no safe stand-in. A port that answered
 * "nothing found" would turn a missing composition into `NOTE_NOT_FOUND`, which
 * sends an agent hunting for a note that is right there. It stays `null` and
 * `requireVault` turns the absence into one loud internal error.
 */
export interface AppServices {
	/** The vault read ports. Supplied by `src/main.ts` once a `Vault` exists. */
	readonly vault?: VaultPorts;
	/** Which surfaces are listening. Read per request so settings hot-apply. */
	readonly transport?: TransportState;
	/** The credential seam. Phase 1's default authenticates nobody. */
	readonly auth?: Authenticator;
	/** Toggle state and third-party plugin availability. */
	readonly features?: FeatureState;
	/** The clock and the correlation-id source. */
	readonly environment?: RequestEnvironment;
}

/**
 * `AppServices` after resolution: every member present.
 *
 * The chain's own `CheckServices` plus the vault ports, which the chain does not
 * read. Extending rather than restating the four, so a member added to the chain's
 * dependencies cannot be forgotten here.
 */
export interface ResolvedAppServices extends CheckServices {
	readonly vault: VaultPorts | null;
}

/**
 * Resolve the tolerant outer shape into the total one.
 *
 * Reads no property of any injected object. A composition step that called
 * `services.features.enabled()` here would put an installation's toggle state into
 * app construction, which is precisely the leak that would make the committed
 * contract document depend on the machine that generated it.
 */
export function resolveAppServices(services: AppServices): ResolvedAppServices {
	return {
		vault: services.vault ?? null,
		transport: services.transport ?? NO_TRANSPORTS,
		auth: services.auth ?? anonymousAuthenticator,
		features: services.features ?? NO_FEATURES,
		environment: services.environment ?? systemEnvironment,
	};
}

/**
 * The vault ports, or a loud internal error naming the missing composition.
 *
 * Not a nullable return and not a stand-in port. A note read reached with no vault
 * behind it is a server fault, and saying so is the difference between a
 * five-minute fix at composition time and an afternoon spent asking why the vault
 * is empty.
 */
export function requireVault(services: ResolvedAppServices): VaultPorts {
	if (services.vault === null) {
		throw new ApiError(
			'INTERNAL_ERROR',
			'No vault read ports are composed into this app, so no request can reach the vault.',
			{ retryable: false },
		);
	}
	return services.vault;
}

/**
 * The app's error handler: one envelope for anything thrown inside a route.
 *
 * ## Why this exists at all
 *
 * Hono's `compose()` catches a handler's throw *inside* the middleware's `next()`
 * and routes it to the app's error handler, so a `try`/`catch` around `next()`
 * never sees it. A middleware alone therefore cannot guarantee one envelope, and
 * without a registered handler a third-party exception escaping a route would
 * answer `text/plain: Internal Server Error` — no envelope, no code, no
 * `request_id`, and whatever message the plugin chose, which is the reference
 * project's error-hygiene failure exactly.
 *
 * Registering it here is also free of the problem `app.use` has: `onError` is held
 * on the instance and never enters the route table, so check 1 of
 * `task contract:check` is unaffected.
 *
 * ## Why the request id is recovered rather than minted
 *
 * A success and the error that replaced it have to carry the same
 * `meta.request_id`, or correlation is worth nothing. `CheckChain.begin` is
 * idempotent per request, so calling it here returns the id the middleware already
 * minted rather than a second one.
 *
 * ## Why the context is typed structurally
 *
 * This app is deliberately untyped — it has to stay assignable to the plain
 * `OpenAPIHono` the contract generator holds — and `Context<Env>` cannot be indexed
 * by a variable name at all, so `c.get('caller')` is not even a legal expression
 * there. `req.raw` is the one thing both the typed and the untyped context have, and
 * a parameter type that is a supertype of both is assignable to either handler
 * signature.
 */
export function errorHandlerFor(
	chain: CheckChain,
): (error: Error, context: { readonly req: { readonly raw: Request } }) => Response {
	return (error, context) => errorResponse(error, { requestId: chain.begin(context.req.raw).requestId });
}

/**
 * Build the `/v1` app.
 *
 * The check chain is constructed here and attached, so the app is never a bag of
 * routes with no checks in front of them. It is not *registered* yet, and
 * `attachCheckChain` explains why: `app.use` records an `ALL *` entry in Hono's
 * route table, which check 1 of `task contract:check` would report as a route
 * with no schema. The task that owns the first route registers it.
 */
export function createApp(services: AppServices): OpenAPIHono {
	const app = new OpenAPIHono();
	const chain = createCheckChain(resolveAppServices(services));
	attachCheckChain(app, chain);
	app.onError(errorHandlerFor(chain));
	return app;
}
