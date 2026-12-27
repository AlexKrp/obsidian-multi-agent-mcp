/**
 * How a route is mounted on the app.
 *
 * ## Why this file exists
 *
 * `app.use('*', …)` records an `ALL *` entry in Hono's route table, and check 1 of
 * `task contract:check` compares that table against the operations in the generated
 * document — so an app-wide `use` fails the gate today for a middleware registration
 * that is not a route. `attachCheckChain` says the task that owns the first route
 * registers the chain; this is how.
 *
 * The chain goes on each route's own `middleware` list. `@hono/zod-openapi`
 * destructures `middleware` and `hide` out of the route config before registering it
 * with the document generator, so a route keeps a real Hono middleware without a
 * `middleware` key appearing in `api/openapi.json`. That is the whole reason the
 * registration spreads the route config rather than mutating it: the object handed to
 * `app.openapi` is `{ ...route, middleware }`, the generator sees `route`, and Hono sees
 * both.
 *
 * ## What a route file therefore looks like
 *
 * ```ts
 * const route = createRoute({ … });                       // module level, the contract
 * export function registerCapabilities(app, chain, …) {    // the composition
 *   app.openapi({ ...route, middleware: guardFor(…) }, (c) => c.json(…, 200));
 * }
 * ```
 *
 * ## The chain is per app, so the route config cannot carry it
 *
 * `createApp` builds the chain from the services it was given, so a module-level constant
 * cannot hold the middleware. Building the route config inside the register function
 * would fix that at the cost of a `createRoute` call per app, and the config must be module
 * level so the *contract* has exactly one definition no matter how many apps exist. Hence
 * the spread.
 */

import { ChangeJournal, type JournalActor } from '../../../core/journal.js';
import { ANONYMOUS_CREDENTIAL_ID } from '../../../core/ratelimit.js';
import type { Scope } from '../../../core/auth/scopes.js';
import type { Context } from 'hono';
import type { OpenAPIHono } from '@hono/zod-openapi';

import {
	REQUEST_DEADLINE_MS_HEADER,
	coreRequirement,
	deadlineFromHeader,
	middlewareFor,
	type CallerIdentity,
	type CheckChain,
	type CheckRequirement,
	type ChainEnv,
	type RefusalObserver,
	type RequestEnvironment,
} from '../middleware.js';

/* ------------------------------------------------------------------------- *
 * Refusal attribution
 * ------------------------------------------------------------------------- */

/** Header names, in one place, because a rename in two files is a silent break. */
const CLIENT_ID_HEADER = 'x-client-id';
const SESSION_ID_HEADER = 'x-session-id';

/**
 * How long an untrusted string may be before it is truncated in the journal.
 *
 * `client_id` and `session_id` are agent-supplied headers and `path` is an
 * agent-supplied query value; all three are stored in the journal and served back, so an
 * unbounded one would let a caller write arbitrary bytes into memory the API then returns.
 * Truncation is the honest answer for a hint, and the alternative — refusing the request —
 * would let an agent choose whether it gets audited at all.
 */
const MAX_HINT_LENGTH = 120;
/** Longer than a hint, because the end of a path is the name of the note. */
const MAX_LOGGED_PATH = 1000;

/** An untrusted string, or `null` for absent, empty, or clamped. */
function clamp(value: string | null, length = MAX_HINT_LENGTH): string | null {
	if (value === null) {
		return null;
	}
	const trimmed = value.trim();
	return trimmed.length === 0 ? null : trimmed.slice(0, length);
}

/** Read one header, trimmed, empty-collapsed to `null`, and length-clamped. */
function readHeader(request: Request, header: string): string | null {
	return clamp(request.headers.get(header));
}

/**
 * The `JournalActor` for a refused request.
 *
 * ## Why the anonymous sentinel rather than "no actor"
 *
 * `JournalActor.actorId` is a non-nullable string. A refusal at step 2 usually leaves the chain
 * with no `CallerState` at all, so there is no identity to read — and
 * `ANONYMOUS_CREDENTIAL_ID` is the same value `ANONYMOUS_CALLER` carries and the same one
 * the rate limiter buckets by, so an unauthenticated refusal lands in one honest place.
 * `tier: 'anonymous'` is what distinguishes it from a real credential, which is the whole
 * reason `JournalActor.tier` has three values.
 *
 * ## A presented token never reaches this
 *
 * `bearerTokenOf` hands the token to the authenticator and nowhere else, and the parameters
 * here are an identity or `null` plus a `Request`. There is no parameter through which a
 * credential *value* could arrive, which is why "Authentication failures are journalled as
 * counts only" is structural rather than a promise — docs/internal/credentials.md, "Authentication
 * mechanics".
 *
 * **Exported** because `POST /v1/context` attributes a served read the same way, and a second
 * mapping from identity to actor would be two answers to "who read this note" free to disagree —
 * which is the exact question the journal exists to answer.
 */
export function actorOf(identity: CallerIdentity | null, request: Request): JournalActor {
	const clientId = readHeader(request, CLIENT_ID_HEADER);
	const sessionId = readHeader(request, SESSION_ID_HEADER);

	if (identity === null || identity.tier === null) {
		return {
			actorId: ANONYMOUS_CREDENTIAL_ID,
			parentId: null,
			tier: 'anonymous',
			clientId,
			sessionId,
		};
	}
	return {
		actorId: identity.credentialId,
		parentId: identity.parentId,
		tier: identity.tier,
		clientId,
		sessionId,
	};
}

/**
 * The journal observer every route's chain is mounted with.
 *
 * `operation` is the journal's own closed vocabulary from `src/core/journal.ts`, not the
 * route's `operationId`: `request_rejected` is what an authentication failure and a scope
 * refusal have in common, and the route that refused is recorded in `detail.operation_id` so
 * nothing is lost by not naming the endpoint in the operation itself.
 *
 * ## `path` is read raw, from the query string
 *
 * A refusal short-circuits **before** the route's zod validator runs — the chain is mounted
 * ahead of the validators — so a path recorded from `c.req.valid('query')` would be absent
 * for exactly the requests most worth recording. The raw value is clamped and is never used
 * as a path; it is a locator in an audit entry.
 *
 * ## Only fields, never a message
 *
 * The `ApiError` is read for `code` alone. Its `message` never reaches the journal: a
 * third-party error string would then live in a durable, queryable record, which is the
 * failure docs/internal/security.md's error hygiene exists to prevent, and the journal is exactly
 * where such a leak would be hardest to notice.
 */
export function journalObserverFor(
	journal: ChangeJournal,
	environment: RequestEnvironment,
	operationId: string,
): RefusalObserver {
	return {
		observe(refusal): void {
			const url = new URL(refusal.request.url);
			journal.append(
				{
					operation: 'request_rejected',
					actor: actorOf(refusal.identity, refusal.request),
					path: clamp(url.searchParams.get('path')),
					result: 'refused',
					code: refusal.error.code,
					detail: {
						request_id: refusal.begun.requestId,
						method: refusal.request.method.toUpperCase(),
						request_path: url.pathname,
						operation_id: operationId,
						transport: refusal.requirement.transport,
					},
				},
				environment.now(),
			);
		},
	};
}

/**
 * The middleware for one route: the check chain, with refusals journalled.
 *
 * ## `RequestEnvironment` is read here, and only here
 *
 * `environment.now()` is called when a refusal is recorded, never at registration time. A
 * clock read during `createApp` would put a reading into app assembly, which `createApp`'s
 * own contract forbids and which `tests/unit/middleware.test.ts` proves it does not do.
 */
export function guardFor(
	chain: CheckChain,
	requirement: CheckRequirement,
	journal: ChangeJournal,
	environment: RequestEnvironment,
	operationId: string,
) {
	// The app knows which transport it serves; a route does not, so every route declares REST.
	const guard = middlewareFor(
		chain,
		{ ...requirement, transport: chain.serves },
		journalObserverFor(journal, environment, operationId),
	);
	const logged: typeof guard = async (context, next) => {
		const refusal = await guard(context, next);
		const answer = await logRequest(chain, context.req.raw, refusal ?? context.res, operationId);
		if (refusal !== undefined) {
			return answer;
		}
		// Emptied first, or Hono copies the answer into yet another one to merge their headers.
		context.res = undefined;
		context.res = answer;
		return undefined;
	};
	return logged;
}

const utf8 = new TextEncoder();

/**
 * Report one finished request to the user's log. Returns the answer to send in place of the given one.
 *
 * The status, the code, and the size are read from the answer itself, so the line says what the client got.
 * Reading it once and sending the text on takes a fifth of the time of reading a clone.
 */
export async function logRequest(chain: CheckChain, request: Request, response: Response, operation: string): Promise<Response> {
	const begun = chain.begin(request);
	const ms = chain.now() - begun.startedAtMs;
	let answer = response;
	try {
		const body = await response.text();
		answer = new Response(body, { status: response.status, headers: response.headers });
		const actor = actorOf(chain.identityOf(begun), request);
		chain.log.request({
			request_id: begun.requestId,
			transport: chain.serves,
			operation: operation.slice(0, MAX_HINT_LENGTH),
			status: response.status,
			code: response.ok ? null : codeIn(body),
			ms,
			bytes: utf8.encode(body).byteLength,
			actor_id: actor.actorId,
			parent_id: actor.parentId,
			client_id: actor.clientId,
			session_id: actor.sessionId,
			path: clamp(new URL(request.url).searchParams.get('path'), MAX_LOGGED_PATH),
		});
	} catch (error: unknown) {
		// The client is owed its answer, whatever happens to the log.
		chain.log.error('a request could not be logged', { request_id: begun.requestId }, error);
	}
	return answer;
}

/** The error code of this API's envelope, or of the MCP protocol's. Null for a body that is neither. */
function codeIn(body: string): string | number | null {
	try {
		const { error } = JSON.parse(body) as { error?: { code?: unknown } };
		return typeof error?.code === 'string' || typeof error?.code === 'number' ? error.code : null;
	} catch {
		return null;
	}
}

/** The requirement every core route on the REST transport declares. */
export function coreRouteRequirement(): CheckRequirement {
	return coreRequirement('rest');
}

/**
 * A core route requirement that carries the scopes the route publishes.
 *
 * ## Why this exists, when `coreRouteRequirement()` already exists
 *
 * docs/internal/api-contract.md, "Required scopes are part of the contract": an operation's `x-scopes`
 * "is in the generated document rather than in a side table because the document is what an agent
 * imports". A scope published there is a promise that the server **checks** it — otherwise the
 * document tells an agent its credential is too narrow when it is not, which is a contract that
 * lies in the direction that costs an agent a support conversation.
 *
 * So a route that declares `x-scopes` passes the same list here, and the check chain enforces it as
 * step 4. `coreRouteRequirement()` declares none and is correct for a route that publishes none —
 * `GET /v1/capabilities`, which is reachable without a credential.
 *
 * **REPORTED as an inherited gap, not silently fixed.** `GET /v1/health` and `GET /v1/audit` publish
 * `x-scopes: ["metadata:read"]` and are mounted with the scope-less requirement. Phase 1's
 * anonymous caller holds every scope so the difference was unobservable while Phase 1 ran
 * unauthenticated. It was fixed anyway, because a route that publishes a scope and does not
 * enforce it is a contract that lies, and the lie is invisible until credentials exist — which
 * is the worst time to discover it.
 */
export function routeRequirement(...scopes: readonly Scope[]): CheckRequirement {
	return Object.freeze({ transport: 'rest', feature: null, scopes: Object.freeze([...scopes]) });
}

/**
 * A requirement that also honours the caller's deadline.
 *
 * `docs/internal/audit-hono-http.md` HTTP-003: `GET /v1/capabilities` advertised a
 * `request_deadline_ms` `default`/`ceiling` pair that no caller could move, because nothing
 * ever set `CheckRequirement.deadlineMs`. The plumbing was all present and unused —
 * `clampDeadlineMs`, `deadlineFor`, the ceiling — so the fix is one registration field, not
 * a mechanism.
 *
 * Separate from `routeRequirement` rather than an extra argument to it, because that one is
 * variadic over scopes and a trailing options object would be indistinguishable from a scope
 * the author mistyped.
 */
export function deadlineRequirement(...scopes: readonly Scope[]): CheckRequirement {
	return Object.freeze({
		transport: 'rest',
		feature: null,
		scopes: Object.freeze([...scopes]),
		deadlineMs: deadlineFromHeader(REQUEST_DEADLINE_MS_HEADER),
	});
}

/**
 * The context a route handler receives.
 *
 * Named so a handler reads `RouteContext` rather than spelling `Context<ChainEnv>`, and so
 * the one place the adapter's handler environment is declared is this line rather than each
 * of the thirteen routes that will exist by T16.
 */
export type RouteContext = Context<ChainEnv>;

/** What `createApp` hands to each route's register function. */
export interface RouteMount {
	readonly app: OpenAPIHono;
	readonly chain: CheckChain;
	readonly journal: ChangeJournal;
	readonly environment: RequestEnvironment;
}