/**
 * The request check chain: transport, authentication, feature gate, scope — in
 * that order, plus the correlation id and the request deadline every response
 * and every service needs.
 *
 * ## The order is the contract
 *
 * docs/internal/credentials.md, "Check order", and docs/internal/open-decisions.md both fix it:
 *
 * ```text
 * 1. transport enabled?   -> 503 TRANSPORT_DISABLED   fix: turn on the listener
 * 2. authenticate         -> 401 AUTH_REQUIRED        fix: use a valid token
 * 3. feature gate         -> FEATURE_DISABLED         fix: user enables the feature
 * 4. scope check          -> 403 PERMISSION_DENIED    fix: mint a wider token
 * ```
 *
 * Each step's remedy belongs to a different actor, which is the whole reason the
 * order is fixed rather than incidental. Transport first, so a stale client
 * pointed at a disabled listener is told the listener is off instead of being
 * handed a 401 it has no way to resolve. Feature before scope, so an agent is not
 * sent to obtain a wider token when the real fix is the user flipping a toggle.
 *
 * The order lives in one array, `CheckChain.steps`, and `run` iterates it. That
 * makes the order **data** rather than a property of a sequence of statements
 * nobody can read off the top of the function, and it makes the order assertable:
 * `tests/unit/middleware.test.ts` drives each adjacent pair and proves the
 * earlier step is the one that refuses.
 *
 * ## Steps 3 and 4 delegate; they do not reimplement
 *
 * The feature step calls `requireFeature` from `src/core/features/gate.ts` and
 * the scope step narrows with `isScope` from `src/core/auth/scopes.ts`. Neither
 * step decides whether a feature is on or whether a scope is real. AGENTS.md rule
 * 5 requires enforcement to live in the core service layer so HTTP and MCP cannot
 * disagree, and a second implementation here is exactly how they would.
 *
 * ## Who may call what
 *
 * A route needs a session unless it says otherwise (`CheckRequirement.credential`):
 * `POST /v1/sessions` needs a role credential, and `GET /v1/capabilities` answers anyone.
 * `src/main.ts` composes the real `CredentialStore`. The default, `anonymousAuthenticator`,
 * is for building the contract document and for tests: it lets everyone in with every scope,
 * and an app built with it serves nothing until a transport is composed too.
 *
 * ## The clock is injected, so every time-dependent rule is testable
 *
 * Nothing here calls `Date.now()`, and nothing schedules a timer. `begin()` reads
 * the injected clock once per request and mints one correlation id, which is what
 * `ResponseMeta.request_id` and the deadline are both derived from. A deadline is
 * a number computed from that reading, not a timer armed to fire: the work it
 * bounds is cooperative (docs/internal/concurrency.md, "Accounting happens during work"),
 * so the chain's job is to publish an honest deadline and let the scan loop ask.
 * A `setTimeout` here would be a second, invisible deadline that could abort work
 * the limiter had already accounted for.
 *
 * ## No `obsidian` import
 *
 * This module names no Obsidian type. The vault is reached through the ports in
 * `src/core/vault/ports.ts`, and identity, feature state, transport state, and the
 * clock are all ports of their own. That is what keeps the chain testable with no
 * running editor, and it is the rule `src/adapters/http/` exists to keep.
 */

import type { Context, MiddlewareHandler } from 'hono';
import type { OpenAPIHono } from '@hono/zod-openapi';

import type { Scope } from '../../core/auth/scopes.js';
import { isScope, SCOPES } from '../../core/auth/scopes.js';
import { requireScopes, type SessionLimit } from '../../core/auth/session-limit.js';
import { NO_DEPENDENCIES, type DependencyStatus } from '../../core/dependencies.js';
import { REQUEST_DEADLINE_MS_CEILING, REQUEST_DEADLINE_MS_DEFAULT } from '../../core/limits.js';
import { requireFeature, type GateContext } from '../../core/features/gate.js';
import { NO_LOG, type ApiLog } from '../../core/log.js';
import { ANONYMOUS_CREDENTIAL_ID } from '../../core/ratelimit.js';
import type { RequestContext } from '../../core/envelope.js';
import { ApiError, isApiError } from '../../errors.js';
import type { FeatureId } from '../../toggles.js';
import { errorResponse, reduceToApiError } from './errors.js';
import { guardRequestBody } from './body.js';

/* ------------------------------------------------------------------------- *
 * Ports
 * ------------------------------------------------------------------------- */

/**
 * Which surface a request arrived on.
 *
 * A transport is a *surface*, never a capability (docs/internal/transport.md, "Two axes"),
 * so it is a setting and not a registry toggle. Both values are served by one
 * listener and gated per path.
 */
export type TransportId = 'rest' | 'mcp';

/**
 * Which surfaces are currently listening.
 *
 * Read per request, never cached here: docs/internal/transport.md, "Hot application", is
 * explicit that changing a transport setting takes effect immediately, so a
 * cached answer would serve a route the user has just switched off.
 */
export interface TransportState {
	enabled(transport: TransportId): boolean;
}

/**
 * A credential tier, as docs/internal/credentials.md defines them.
 *
 * There is no third tier and no admin tier. Credential management is a settings-UI
 * capability, so there is no root secret this type could leak.
 */
export type CredentialTier = 'scoped' | 'session';

/**
 * Who is making this request.
 *
 * `credentialId` is the swarm isolation key: it is what the per-credential rate
 * bucket, the per-credential concurrency slot, and the journal's `actor_id` all
 * bucket by. With no credential id there is no unit to divide by, so ten agents
 * compete for one global limit and the loudest wins — which is why step 2 always
 * produces one, even when it is the anonymous sentinel.
 *
 * `tier === null` **is** the unauthenticated marker. It is deliberately a third
 * state rather than a boolean beside a tier: "tier" and "authenticated" would be
 * two fields for one fact, and the two would eventually disagree.
 */
export interface CallerIdentity {
	readonly credentialId: string;
	/** The role credential behind a session; null for any other caller. */
	readonly parentId: string | null;
	readonly label: string;
	/** Which tier minted this identity, or `null` for the unauthenticated caller. */
	readonly tier: CredentialTier | null;
	readonly scopes: readonly Scope[];
	/** Epoch milliseconds, or null when it does not expire. */
	readonly expiresAt: number | null;
	/** What a session may not do although its credential may. */
	readonly limit: SessionLimit | null;
	/** The caller named a session that is not live, so this is only its role credential. */
	readonly sessionEnded?: true;
}

/**
 * The credential seam. `CredentialStore` in `src/core/auth/credentials.ts` implements it.
 *
 * `identify` receives the presented bearer token, or `null` when the request
 * carried no `Authorization` header, and returns an identity or `null` when the
 * token does not identify a caller. Returning `null` is what step 2 turns into
 * `AUTH_REQUIRED`; throwing is reserved for a store that is itself broken.
 *
 * An implementation must compare in constant time over a hash, must never log the
 * presented token at any severity, and must not treat `null` as "anonymous" —
 * an absent token and an invalid token are both refusals once credentials exist.
 */
export interface Authenticator {
	identify(presentedToken: string | null): Promise<CallerIdentity | null>;
}

/**
 * Toggle state and third-party plugin availability.
 *
 * Both are read per request. docs/internal/transport.md's hot-application rule applies to
 * toggles as much as to transports, and `DependencyProbe.status()` in
 * `src/core/dependencies.ts` is specified as per-request for the same reason.
 */
export interface FeatureState {
	/** Feature ids the user has explicitly enabled. */
	enabled(): readonly FeatureId[];
	/** Which third-party plugins are currently present. */
	dependencies(): DependencyStatus;
}

/**
 * Time and correlation ids, as one injection point.
 *
 * Injected rather than read so every time-dependent rule here is deterministic
 * under test: `docs/internal/concurrency.md` requires a per-request deadline, and a
 * deadline computed from an ambient clock cannot be asserted on.
 */
export interface RequestEnvironment {
	/** Epoch milliseconds. The only clock this module reads. */
	now(): number;
	/** A fresh correlation id, shaped `req_…` as docs/internal/api-contract.md shows. */
	newRequestId(): string;
}

/**
 * The services the chain needs. Every one is required here; `AppServices` in
 * `src/adapters/http/app.ts` is the tolerant outer shape and resolves to this.
 */
export interface CheckServices {
	readonly transport: TransportState;
	readonly auth: Authenticator;
	readonly features: FeatureState;
	readonly environment: RequestEnvironment;
	/** The transport this app answers for. Absent means REST. */
	readonly serves?: TransportId;
	/** The user's own log. Absent, nothing is written. */
	readonly log?: ApiLog;
}

/* ------------------------------------------------------------------------- *
 * Safe defaults
 * ------------------------------------------------------------------------- */

/**
 * No surface listening.
 *
 * The default is "off" because both axes in docs/internal/transport.md default to off and
 * because an app assembled without a transport state must not serve: a default of
 * "on" would turn a missing composition into a live listener.
 */
export const NO_TRANSPORTS: TransportState = Object.freeze({
	enabled: () => false,
});

/**
 * The anonymous caller: no credential, every scope.
 *
 * Reachable only through `anonymousAuthenticator`, which no shipped composition uses.
 *
 * It is exported so a test can assert against the same object the chain uses,
 * rather than a copy that could drift from it.
 */
export const ANONYMOUS_CALLER: CallerIdentity = Object.freeze({
	credentialId: ANONYMOUS_CREDENTIAL_ID,
	parentId: null,
	label: 'anonymous',
	tier: null,
	scopes: Object.freeze([...SCOPES]),
	expiresAt: null,
	limit: null,
});

/** Who a public route sees when the token is missing or unusable: nobody, holding nothing. */
const UNIDENTIFIED_CALLER: CallerIdentity = Object.freeze({ ...ANONYMOUS_CALLER, scopes: Object.freeze([]) });

/**
 * The authenticator for an app with no credential store: every caller is the anonymous caller.
 *
 * A presented token is ignored rather than compared, because there is nothing to
 * compare it against. It is also never echoed, never logged, and never recorded —
 * the only thing this module does with a token is hand it here.
 */
export const anonymousAuthenticator: Authenticator = Object.freeze({
	identify: () => Promise.resolve(ANONYMOUS_CALLER),
});

/** Every feature off and every dependency absent: the state before any deliberate act. */
export const NO_FEATURES: FeatureState = Object.freeze({
	enabled: () => Object.freeze([]) as readonly FeatureId[],
	dependencies: () => NO_DEPENDENCIES,
});

/**
 * The real clock and a random correlation id.
 *
 * The only ambient reads in this module, and both are confined to one object so a
 * test replaces them wholesale. `crypto.randomUUID` is the platform's own, not a
 * dependency: the id has to be unique and unguessable, and a hand-rolled counter
 * would be guessable.
 */
export const systemEnvironment: RequestEnvironment = Object.freeze({
	now: () => Date.now(),
	newRequestId: () => `req_${crypto.randomUUID()}`,
});

/* ------------------------------------------------------------------------- *
 * What a request needs
 * ------------------------------------------------------------------------- */

/**
 * What one route needs from the chain.
 *
 * Declared per route rather than derived from the URL, because the two differ: a
 * URL names a resource, and `feature`/`scopes` name the conditions for using it.
 * A core route passes `feature: null` — the core is not a toggle and inventing a
 * fake feature to hold three scopes is what `src/core/auth/scopes.ts` explains it
 * is avoiding.
 */
export interface CheckRequirement {
	/** Which surface this request arrived on. */
	readonly transport: TransportId;
	/** The feature the route needs, or `null` for the always-on core. */
	readonly feature: FeatureId | null;
	/**
	 * Scopes the route declares, beyond whatever the feature toggle itself
	 * requires.
	 *
	 * The chain checks the union of this and the toggle's scopes, so a route
	 * cannot under-declare its way past a feature's own requirement.
	 */
	readonly scopes: readonly Scope[];
	/**
	 * Requested deadline in milliseconds, clamped to the published ceiling.
	 * Absent means the published default.
	 *
	 * A **resolver** as well as a number, because a requirement is built once at route
	 * registration while a deadline is a property of one request.
	 * `docs/internal/audit-hono-http.md` HTTP-003 found this field declared, read, and never set by any
	 * registration — so `clampDeadlineMs`, `REQUEST_DEADLINE_MS_CEILING`, and the
	 * `default`/`ceiling` pair `GET /v1/capabilities` advertises all resolved to the default
	 * branch, and A16's pre-filter stop could never see a deadline.
	 */
	readonly deadlineMs?: number | RequestDeadlineResolver;
	/**
	 * Which kind of credential the route takes. Absent means `session`, so a route that says
	 * nothing is protected.
	 */
	readonly credential?: 'session' | 'role' | 'role_or_session' | 'optional';
	/** The body ceiling for this route. Absent means the published `max_request_body_bytes`. */
	readonly maxBodyBytes?: number;
}

/**
 * The header carrying a requested deadline.
 *
 * Named here rather than in `mount.ts` beside the other request headers because the resolver
 * below is what consumes it, and a name with no reader is a name that drifts.
 */
export const REQUEST_DEADLINE_MS_HEADER = 'request_deadline_ms';

/**
 * Read one request's requested deadline.
 *
 * Takes the request rather than a value because the requirement that holds it is built once
 * at registration and shared by every request to that route.
 */
export type RequestDeadlineResolver = (request: Request) => number | undefined;

/**
 * A deadline read from a request header.
 *
 * ## Why a header, not a body field
 *
 * All three routes that take a deadline are `POST`s with a JSON body, and the check chain
 * runs **before** that body is read — the body guard was moved behind the chain in HTTP-001.
 * A deadline read from the body would have to consume the stream here, which is exactly what
 * the guard exists to prevent. A header is available at chain time and costs nothing.
 *
 * ## The value is not trusted
 *
 * Clamped by `clampDeadlineMs`: anything unparseable, non-finite, zero, or negative becomes
 * the published default, and anything above the ceiling becomes the ceiling. A caller cannot
 * buy unbounded work, and cannot make the API do nothing by sending `request_deadline_ms=0`.
 * The same discipline `journal` applies to the raw path in an audit entry.
 */
export function deadlineFromHeader(name: string): RequestDeadlineResolver {
	return (request: Request): number | undefined => {
		const raw = request.headers.get(name);
		if (raw === null || raw.trim() === '') {
			return undefined;
		}
		const parsed = Number(raw);
		return Number.isFinite(parsed) ? parsed : undefined;
	};
}

/**
 * A requirement for a core route on a given surface: no feature, no scopes of its
 * own, the published default deadline.
 *
 * Exported because every core route needs exactly this and restating it four
 * times in T12–T16 is four chances to spell a scope wrong.
 */
export function coreRequirement(transport: TransportId): CheckRequirement {
	return Object.freeze({ transport, feature: null, scopes: Object.freeze([]) });
}

/* ------------------------------------------------------------------------- *
 * The deadline
 * ------------------------------------------------------------------------- */

/**
 * Clamp a requested deadline into the published range.
 *
 * Clamped rather than honoured: `src/core/limits.ts` records that a deadline
 * exists to bound the user's event loop, not to be negotiated per request. A
 * request for more than `REQUEST_DEADLINE_MS_CEILING` is served the ceiling, and
 * a nonsensical value falls back to the default rather than to `NaN`, which would
 * make every later comparison with it false — a deadline that can never be reached
 * is not a deadline.
 */
export function clampDeadlineMs(requestedMs: number): number {
	if (!Number.isFinite(requestedMs)) {
		return REQUEST_DEADLINE_MS_DEFAULT;
	}
	return Math.min(REQUEST_DEADLINE_MS_CEILING, Math.max(1, Math.ceil(requestedMs)));
}

/** The number a requirement carries, or the one this particular request asked for. */
function resolveDeadlineMs(
	deadline: number | RequestDeadlineResolver | undefined,
	request: Request,
): number | undefined {
	return typeof deadline === 'function' ? deadline(request) : deadline;
}

/** The absolute instant this request's work must stop by. */
export function deadlineFor(startedAtMs: number, requestedMs?: number): number {
	return startedAtMs + clampDeadlineMs(requestedMs ?? REQUEST_DEADLINE_MS_DEFAULT);
}

/**
 * Whether a deadline has passed.
 *
 * A pure function of the two numbers so a scan loop's abort predicate needs no
 * clock of its own — `RequestGuard.shouldContinue()` in `src/core/ratelimit.ts`
 * has the same shape, and this is the same question asked about a different
 * deadline.
 */
export function isDeadlineSpent(deadlineAtMs: number, nowMs: number): boolean {
	return nowMs >= deadlineAtMs;
}

/* ------------------------------------------------------------------------- *
 * The steps
 * ------------------------------------------------------------------------- */

/**
 * The four checks, in the order they run.
 *
 * A named union rather than four unlabelled functions so a refusal can say which
 * step produced it, and so a missing step is a name rather than an index.
 */
export const CHECK_STEPS = ['transport', 'authenticate', 'feature', 'scope'] as const;

export type CheckStepName = (typeof CHECK_STEPS)[number];

/**
 * One request in flight, and what the earlier steps established.
 *
 * Mutable on purpose and owned by the chain: a step publishes what it learned by
 * writing a field, and nothing else can. It is created once per run and never
 * escapes — `run` returns a frozen `CallerState` instead, so a later step cannot
 * rewrite the identity an earlier one published.
 */
export interface CheckRun {
	/** The correlation id and the clock reading this run started from. */
	readonly begun: RequestBegun;
	/** The request itself, so a step can read its headers. */
	readonly request: Request;
	readonly requirement: CheckRequirement;
	/** Absolute instant the work must stop by. */
	readonly deadlineAtMs: number;
	/** Set by the authenticate step. */
	identity: CallerIdentity | null;
	/** Set by the feature step, whether or not a feature was required. */
	gate: GateContext | null;
	/** The scopes the feature toggle itself requires, narrowed to real scopes. */
	featureScopes: readonly Scope[];
}

/**
 * One check. Returns nothing; refuses by throwing a typed `ApiError`.
 *
 * `ApiError` rather than a boolean because every refusal in this chain has a code,
 * a retryability, and a recovery hint an agent can act on, and a boolean would
 * force each caller to rebuild all three.
 */
export interface CheckStep {
	readonly name: CheckStepName;
	run(run: CheckRun): Promise<void> | void;
}

/** What `begin()` establishes before any step looks at the request. */
export interface RequestBegun {
	readonly requestId: string;
	readonly startedAtMs: number;
}

/** How a transport is named in a message an agent will read. */
const TRANSPORT_LABELS: Readonly<Record<TransportId, string>> = Object.freeze({
	rest: 'REST',
	mcp: 'MCP',
});

/**
 * Step 1: is this surface listening?
 *
 * First, deliberately, and the refusal names the remedy in `recovery` rather than
 * only in prose: `docs/internal/transport.md` specifies `action: "enable_transport"` with
 * the transport id, so an agent can act on it without reading a message.
 */
function transportStep(services: CheckServices): CheckStep {
	return {
		name: 'transport',
		run(run) {
			if (services.transport.enabled(run.requirement.transport)) {
				return;
			}
			const transport = run.requirement.transport;
			throw new ApiError(
				'TRANSPORT_DISABLED',
				`The ${TRANSPORT_LABELS[transport]} transport is disabled. Only the user can switch it on, in Obsidian settings → Multi-Agent MCP → Server.`,
				{
					retryable: false,
					recovery: {
						action: 'enable_transport',
						parameters: { transport },
					},
					details: { transport },
				},
			);
		},
	};
}

/**
 * Step 2: who is this, and is it the kind of credential this route takes?
 *
 * The refusal is the same whether the token was missing, wrong, expired, or the wrong kind:
 * nothing can be probed, and the remedy is the same too. The identity is published before the
 * kind is judged, so a known credential refused here is journalled by name.
 */
function authenticateStep(services: CheckServices): CheckStep {
	return {
		name: 'authenticate',
		async run(run) {
			const needs = run.requirement.credential ?? 'session';
			run.identity = await services.auth.identify(bearerTokenOf(run.request));
			if (needs === 'optional') {
				run.identity ??= UNIDENTIFIED_CALLER;
				return;
			}
			const tier = run.identity?.tier ?? null;
			if (needs === 'role_or_session' ? tier !== null && run.identity?.sessionEnded !== true : run.identity !== null && (tier === 'scoped') === (needs === 'role')) {
				return;
			}
			if (needs === 'role_or_session' && run.identity?.sessionEnded === true) {
				throw sessionEnded();
			}
			throw needs !== 'session' ? roleRequired() : sessionRequired(run.requirement.transport);
		},
	};
}

function sessionRequired(transport: TransportId): ApiError {
	if (transport === 'mcp') {
		return new ApiError(
			'AUTH_REQUIRED',
			'This tool needs a live session. Call open_session once, then pass the credential_id it ' +
				'returns as "session" on every call.',
			{ retryable: false, recovery: { action: 'open_session', tool: 'open_session' } },
		);
	}
	return new ApiError(
		'AUTH_REQUIRED',
		'This request needs a live session. Open one with POST /v1/sessions, using a role credential, ' +
			'and send its token as "Authorization: Bearer <token>".',
		{
			retryable: false,
			recovery: { action: 'open_session', parameters: { method: 'POST', path: '/v1/sessions' } },
		},
	);
}

/** Also the warning of `read_capabilities`, which answers instead of refusing. */
export const SESSION_NOT_LIVE =
	'The session you passed is not live. Call open_session without "session" to get a new one of your own.';

/** Never a new session in its place: one without its opener would not be limited by it, or end with it. */
function sessionEnded(): ApiError {
	return new ApiError('AUTH_REQUIRED', SESSION_NOT_LIVE, {
		retryable: false,
		recovery: { action: 'open_session', tool: 'open_session' },
	});
}

function roleRequired(): ApiError {
	return new ApiError(
		'AUTH_REQUIRED',
		'Opening a session needs a role credential, sent as "Authorization: Bearer <token>". ' +
			'The user creates one in Obsidian settings → Multi-Agent MCP → Credentials.',
		{ retryable: false, recovery: { action: 'mint_credential' } },
	);
}

/**
 * Extract the bearer token, or `null` when there is no usable one.
 *
 * `null` covers three distinguishable cases — no header, a scheme that is not
 * `Bearer`, and a `Bearer` with nothing after it — and collapsing them is
 * deliberate: the caller must not be able to probe which one it was.
 *
 * The scheme comparison is case-insensitive because RFC 7235 says it is, and the
 * token itself is returned verbatim because that is the value the credential store
 * hashes.
 */
export function bearerTokenOf(request: Request): string | null {
	const header = request.headers.get('authorization');
	if (header === null) {
		return null;
	}
	const match = /^bearer[ \t]+(\S.*)$/i.exec(header.trim());
	return match?.[1] ?? null;
}

/**
 * Step 3: is the feature on, and are its dependencies present?
 *
 * Always publishes the gate context, even for a core route, because a service
 * behind the core still needs it and rebuilding it there would be a second
 * source. For a feature route it delegates to `requireFeature`, which raises
 * `FEATURE_DISABLED` for an off toggle and `INTEGRATION_UNAVAILABLE` for a missing
 * plugin — AGENTS.md rule 8 requires the latter and forbids a generic 500.
 *
 * The toggle's own scopes are narrowed here rather than trusted: the registry
 * declares `readonly string[]`, and `task contract:check` is what keeps those
 * strings real. A scope that is not in the canonical list is a repository defect,
 * so it is reported as one instead of being compared against a credential and
 * quietly refusing every request.
 */
function featureStep(services: CheckServices): CheckStep {
	return {
		name: 'feature',
		run(run) {
			const gate: GateContext = {
				enabled: services.features.enabled(),
				dependencies: services.features.dependencies(),
			};
			run.gate = gate;

			const feature = run.requirement.feature;
			if (feature === null) {
				return;
			}
			run.featureScopes = narrowScopes(requireFeature(feature, gate).scopes, feature);
		},
	};
}

/**
 * Narrow a registry-declared scope list to real scopes, or report the defect.
 *
 * @throws ApiError `INTERNAL_ERROR` when the toggle registry names a scope that
 * is not in `src/core/auth/scopes.ts`. `task contract:check` check 5 is supposed
 * to make this unreachable; raising here means a registry edit that skipped the
 * gate fails loudly at the request that used it rather than refusing every caller
 * with a scope error that names a scope nobody can hold.
 */
function narrowScopes(declared: readonly string[], feature: FeatureId): readonly Scope[] {
	return declared.map((scope) => {
		if (!isScope(scope)) {
			throw new ApiError(
				'INTERNAL_ERROR',
				'The toggle registry declares a scope that is not in the canonical scope list.',
				{ retryable: false, details: { feature, scope } },
			);
		}
		return scope;
	});
}

/**
 * Step 4: does this caller hold what the route needs?
 *
 * Checks the union of the route's declared scopes and the feature toggle's, so a
 * route cannot declare fewer than its feature requires. A refusal names exactly
 * the missing scopes, in the canonical order they were requested, and points at
 * `action: "mint_credential"` — which is a settings-UI action, because
 * docs/internal/credentials.md rules out a token issuance endpoint on self-escalation
 * grounds.
 */
function scopeStep(): CheckStep {
	return {
		name: 'scope',
		run(run) {
			const identity = run.identity ?? missingEstablishment('authenticate', run.begun.requestId);
			const required = unionScopes(run.requirement.scopes, run.featureScopes);
			requireScopes(required, identity.scopes, identity.limit);
		},
	};
}

/**
 * The two scope lists, de-duplicated, in the order they were requested.
 *
 * A route that repeats its feature's scope is normal — `search` declares
 * `search:read` and a search route declares it too — and a duplicate in the
 * refusal message would read as a bug in the API.
 */
function unionScopes(declared: readonly Scope[], fromFeature: readonly Scope[]): readonly Scope[] {
	const seen = new Set<Scope>(declared);
	const union = [...declared];
	for (const scope of fromFeature) {
		if (!seen.has(scope)) {
			seen.add(scope);
			union.push(scope);
		}
	}
	return union;
}

/**
 * A step that did not run.
 *
 * Loud rather than tolerated. A chain built without the authenticate step would
 * otherwise reach the scope check with no identity and refuse every request with
 * `PERMISSION_DENIED`, which reads as an authorization problem and sends whoever
 * is debugging it looking at credentials instead of at the chain.
 */
function missingEstablishment(step: CheckStepName, requestId: string): never {
	throw new ApiError(
		'INTERNAL_ERROR',
		`The "${step}" check did not run, so this request never established the state it needs.`,
		{ retryable: false, details: { step, request_id: requestId } },
	);
}

/* ------------------------------------------------------------------------- *
 * The chain
 * ------------------------------------------------------------------------- */

/**
 * What the chain publishes for a request that passed every check.
 *
 * Frozen, because it is what a handler builds its response from and a handler
 * that could edit its own `request_id` or `deadlineAtMs` would break the
 * correlation and the deadline in one line.
 */
export interface CallerState {
	readonly requestId: string;
	readonly startedAtMs: number;
	readonly deadlineAtMs: number;
	readonly identity: CallerIdentity;
	readonly gate: GateContext;
	/**
	 * Pre-built envelope context, so `meta.request_id` is the same value in every
	 * response without each handler remembering to pass it.
	 */
	readonly envelope: RequestContext;
}

export interface CheckChain {
	/** The transport every route on this chain is served over. */
	readonly serves: TransportId;
	readonly log: ApiLog;
	/** Epoch milliseconds, from the clock `begin` reads. */
	now(): number;
	/** The four steps, in the order they run. The order is the contract. */
	readonly steps: readonly CheckStep[];
	/**
	 * Mint the correlation id for a request and read the clock, once, before anything
	 * else looks at it.
	 *
	 * Separate from `run` so a refusal still has an id to report: a request that never
	 * authenticated is still a request somebody has to correlate. Takes the request
	 * because the id belongs to *it* — and because that is what makes `begin`
	 * idempotent, so a request can never be given two ids by two callers.
	 */
	begin(request: Request): RequestBegun;
	/** Let a request that replaced another keep its id. Reading a body forces the replacement. */
	carry(begun: RequestBegun, request: Request): void;
	/**
	 * The identity established so far for `begun`, or `null`.
	 *
	 * Exists for one case: `docs/internal/audit-repository.md` R-007. A caller that authenticates and
	 * is then refused on scope throws out of `run`, so `run`'s return value never arrives and
	 * the middleware held only its own `null`. Journalling that produced `actor_id:
	 * "anonymous"` for a credential that was refused, which loses the only thing the journal
	 * answers. The authenticate step publishes the identity before any later step can fail,
	 * so this is already correct on every path that reached it.
	 */
	identityOf(begun: RequestBegun): CallerIdentity | null;
	/** Run every step in order, or throw the first refusal. */
	run(begun: RequestBegun, request: Request, requirement: CheckRequirement): Promise<CallerState>;
}

/**
 * Build the check chain over a set of services.
 *
 * The four steps are constructed here, in order, and the array is frozen: nothing
 * downstream can reorder the chain, drop a step, or insert one between transport
 * and auth. A test asserts the order; this makes it unchangeable rather than merely
 * tested.
 *
 * `begunByRequest` is the one piece of mutable state here, and it is deliberately
 * not module state: it belongs to this chain, it is keyed by the `Request`, and a
 * `WeakMap` means an entry dies with the request that made it. It exists so the
 * app's error handler can recover the id a route was already given — a failure
 * inside a handler never reaches the middleware, so there is no other way to keep
 * `meta.request_id` the same value in a success and in the error it replaced.
 */
export function createCheckChain(services: CheckServices): CheckChain {
	const steps: readonly CheckStep[] = Object.freeze([
		transportStep(services),
		authenticateStep(services),
		featureStep(services),
		scopeStep(),
	]);
	const begunByRequest = new WeakMap<Request, RequestBegun>();
	const runByBegun = new WeakMap<RequestBegun, CheckRun>();

	return {
		serves: services.serves ?? 'rest',
		log: services.log ?? NO_LOG,
		now: () => services.environment.now(),
		steps,
		begin(request: Request): RequestBegun {
			const existing = begunByRequest.get(request);
			if (existing !== undefined) {
				return existing;
			}
			const begun: RequestBegun = Object.freeze({
				requestId: services.environment.newRequestId(),
				startedAtMs: services.environment.now(),
			});
			begunByRequest.set(request, begun);
			return begun;
		},
		carry(begun: RequestBegun, request: Request): void {
			begunByRequest.set(request, begun);
		},
		identityOf(begun: RequestBegun): CallerIdentity | null {
			return runByBegun.get(begun)?.identity ?? null;
		},

		async run(begun: RequestBegun, request: Request, requirement: CheckRequirement): Promise<CallerState> {
			const run: CheckRun = {
				begun,
				request,
				requirement,
				deadlineAtMs: deadlineFor(begun.startedAtMs, resolveDeadlineMs(requirement.deadlineMs, request)),
				identity: null,
				gate: null,
				featureScopes: Object.freeze([]),
			};
			// Published before the first step runs, so a refusal at any depth leaves the
			// identity the authenticate step established readable. `WeakMap` keyed on the
			// frozen begun record, so this holds the run and nothing outlives the request.
			runByBegun.set(begun, run);

			for (const step of steps) {
				await step.run(run);
			}

			return Object.freeze({
				requestId: begun.requestId,
				startedAtMs: begun.startedAtMs,
				deadlineAtMs: run.deadlineAtMs,
				identity: run.identity ?? missingEstablishment('authenticate', begun.requestId),
				gate: run.gate ?? missingEstablishment('feature', begun.requestId),
				envelope: Object.freeze({ requestId: begun.requestId }),
			});
		},
	};
}

/* ------------------------------------------------------------------------- *
 * Mounting
 * ------------------------------------------------------------------------- */

/** The Hono context variables the chain publishes. */
export interface RequestVariables {
	readonly caller: CallerState;
	/**
	 * How to journal a failure raised **below** this middleware, or absent when the route
	 * published no observer.
	 *
	 * ## Why this exists, and why the middleware cannot do it itself
	 *
	 * Hono's `compose()` wraps **every** handler in its own `try`/`catch`:
	 *
	 * ```js
	 * if (handler) try { res = await handler(context, () => dispatch(i + 1)); }
	 * catch (err) { res = await onError(err, context); isError = true; }
	 * ```
	 *
	 * So a handler's throw is caught one dispatch level *below* this middleware, turned into a
	 * resolved `Response`, and handed to the app's `onError`. By the time control returns here,
	 * `await next()` has **resolved normally** — the rejection this `try` is waiting for was
	 * consumed one frame down and never arrives.
	 *
	 * That is why `catch` below sees chain refusals and nothing else: those are thrown by
	 * `chain.run()` *before* `next()` is called, so they do propagate. Verified by probe rather
	 * than read off a comment — a comment in this file states the same conclusion, and this
	 * paragraph exists because that comment's scope was once read too widely.
	 *
	 * `onError` is the only place that sees both, which is where this closure is called from.
	 * It is published on the context rather than closed over at registration time because the
	 * route's own observer, `requirement`, and `identity` only exist per request.
	 */
	readonly reportHandlerFailure?: (error: unknown) => void;
}

/** The environment a chain reads from inside a Hono handler. */
export type ChainEnv = { Variables: RequestVariables };

/**
 * One refusal, as the observer sees it.
 *
 * Everything here is already-reduced and already-identified: the observer is not
 * handed the thrown value, so it cannot read a third-party message, and it is not
 * handed the credential, so it cannot record one.
 */
export interface RefusalRecord {
	readonly begun: RequestBegun;
	readonly request: Request;
	readonly requirement: CheckRequirement;
	/** The identity step 2 established, or `null` when it refused or never ran. */
	readonly identity: CallerIdentity | null;
	readonly error: ApiError;
}

/**
 * What is told about a refusal.
 *
 * One method, not an event emitter and not a callback bag: there is exactly one
 * consumer in Phase 1 (the audit journal) and a second one would be a second
 * place a refusal could be observed, recorded, or dropped.
 *
 * `observe` is called on the failure path only, and an exception it throws is
 * caught: a journal that is full, or a disk that is full, must not be able to
 * replace the caller's error envelope with a different one.
 */
export interface RefusalObserver {
	observe(refusal: RefusalRecord): void;
}

/**
 * Wrap a route's requirement in the chain as Hono middleware.
 *
 * Every refusal and every unhandled throw below the chain becomes the one error
 * envelope, with the request id `begin()` already minted. That includes a handler
 * that throws something we did not raise: `errorResponse` maps it to the fixed
 * `INTERNAL_ERROR`, so a third-party exception cannot choose its own status or
 * message on its way out.
 *
 * ## The observer is how `/v1/audit` is never empty
 *
 * docs/internal/api-contract.md requires the journal to carry "at minimum authentication
 * failures and denied operations" from the first release. The middleware is the
 * one place every refusal passes through — the route handler never sees a refusal,
 * because a refusal short-circuits before it — so the observer belongs here rather
 * than in each route. A route that journalled its own refusals would need to catch
 * around `next()`, and `compose()` catches a handler's throw *inside* the
 * middleware's `next()`, so a route-level `try`/`catch` never sees it at all.
 *
 * The observer sees the *same* reduction `errorResponse` performs
 * (`reduceToApiError`), so the code recorded in the journal is the code the client
 * received.
 *
 * `middlewareFor` deliberately does **not** register anything on an app. See
 * `attachCheckChain` for why registration is a separate, later step.
 */
export function middlewareFor(
	chain: CheckChain,
	requirement: CheckRequirement,
	observer?: RefusalObserver,
): MiddlewareHandler<ChainEnv> {
	return async (context: Context<ChainEnv>, next) => {
		const begun = chain.begin(context.req.raw);
		// Published before the chain runs, so a failure at any depth below this middleware is
		// reportable. `identity` is read through the closure, so the reporter sees the value
		// step 2 established rather than the `null` that exists at this point.
		if (observer !== undefined) {
			context.set('reportHandlerFailure', (error: unknown): void => {
				notifyObserver(observer, {
					begun,
					request: context.req.raw,
					requirement,
					identity,
					error: reduceToApiError(error),
				});
			});
		}
		// Held here rather than read back off the context: the context's type says
		// `caller` is always present, which is a claim about a request that got past
		// Holds the success path's identity for the reporter below. A refusal does **not** read
		// it — `chain.identityOf(begun)` is authoritative there, because this line never runs
		// when a step throws. See R-007 in `docs/internal/audit-repository.md`.
		let identity: CallerIdentity | null = null;
		try {
			const caller = await chain.run(begun, context.req.raw, requirement);
			identity = caller.identity;
			context.set('caller', caller);
			// The body guard, here rather than as `app.use('*', …)`.
			//
			// It still runs before the route handler and so before the declared body is
			// validated, which is the only property the cap depends on — a limit enforced
			// *inside* the handler would arrive after the body was buffered, bounding nothing.
			// What moving it here buys is everything that runs between: transport,
			// authentication, feature and scope now all refuse before a byte is read, and the
			// refusal reaches the observer set above instead of escaping unmetered and
			// unrecorded. See `docs/internal/audit-hono-http.md` HTTP-001.
			const proceed = (): Promise<void> => {
				chain.carry(begun, context.req.raw);
				return next();
			};
			await guardRequestBody(context, proceed, requirement.maxBodyBytes);
		} catch (error: unknown) {
			logFailure(chain, context.req.raw, error);
			const refusal = reduceToApiError(error);
			notifyObserver(observer, {
				begun,
				request: context.req.raw,
				requirement,
				// **`chain.identityOf(begun)`, not the local.** R-007: the local is assigned
				// only after `chain.run` *returns*, and a scope refusal throws out of it — so a
				// credential that authenticated and was then denied was journalled as
				// `anonymous`, losing the one thing the journal exists to answer. Invisible while
				// every caller is anonymous, and wrong the day credentials land.
				identity: chain.identityOf(begun),
				error: refusal,
			});
			return errorResponse(refusal, { requestId: begun.requestId });
		}
		// Explicit, because the success path returns nothing and `noImplicitReturns`
		// is right to refuse a function that falls off the end after a branch that
		// does return.
		return undefined;
	};
}

/**
 * Tell the user's own log why a request failed. The one place left that still holds the original error.
 *
 * A conflict with a cause is a change that failed halfway, which is a fault and not a refusal.
 */
export function logFailure(chain: CheckChain, request: Request, error: unknown): void {
	const about = {
		request_id: chain.begin(request).requestId,
		// Without the query string, which can hold what somebody searched for.
		request: `${request.method} ${new URL(request.url).pathname}`,
	};
	const isRefusal =
		isApiError(error) &&
		error.code !== 'INTERNAL_ERROR' &&
		!(error.code === 'REVISION_CONFLICT' && error.cause !== undefined);
	if (isRefusal) {
		chain.log.debug(`refused with ${error.code}`, about, error);
	} else {
		chain.log.error('a request failed', about, error);
	}
}

/**
 * Tell the observer, and never let it break the response.
 *
 * Swallowed deliberately, and the swallow is commented because a bare `catch {}`
 * is exactly the kind of thing this repository does not leave unexplained: the
 * journal is an audit substrate, and a substrate that can turn a `401` into a `500`
 * would be a denial-of-service with extra steps. The entry is lost, the client
 * still gets the refusal it earned, and the failure is visible in the absence of
 * the entry — which is why `InMemoryJournal` bounds its own growth instead of
 * failing.
 */
function notifyObserver(observer: RefusalObserver | undefined, record: RefusalRecord): void {
	if (observer === undefined) {
		return;
	}
	try {
		observer.observe(record);
	} catch {
		// See above. The refusal is the answer the caller is owed.
	}
}

/**
 * Where a built chain is kept on its app.
 *
 * A symbol rather than a string so it cannot collide with a Hono member, cannot
 * be reached by accident from a spread or a `JSON.stringify`, and does not appear
 * in anything that walks an app's own properties.
 */
const CHECK_CHAIN: unique symbol = Symbol('multi-agent-mcp.http.checkChain');

/**
 * Attach a chain to the app it was built for.
 *
 * ## Why this does not call `app.use`
 *
 * `app.use` records an `ALL *` entry in Hono's own route table, and check 1 of
 * `task contract:check` compares that table against the operations in the
 * generated document. An `ALL` entry is not an OpenAPI method, so it can never be
 * documented, and the gate would fail today with `missing_schema` for a middleware
 * registration that is not a route at all.
 *
 * So the chain is built in `createApp` and attached here, and the task that owns
 * the first route registers it. The alternative — teaching the auditor to ignore
 * `ALL` — is a change to `src/contract/`, which is out of scope here and is
 * recorded as the fix rather than worked around by hiding the chain.
 */
export function attachCheckChain(app: OpenAPIHono, chain: CheckChain): OpenAPIHono {
	Object.defineProperty(app, CHECK_CHAIN, { value: chain, enumerable: false });
	return app;
}

/**
 * The chain attached to an app.
 *
 * @throws Error when the app was not built by `createApp`. A missing chain is a
 * composition mistake, and the message says which function builds one.
 */
export function checkChainOf(app: object): CheckChain {
	const chain = (app as { [CHECK_CHAIN]?: CheckChain })[CHECK_CHAIN];
	if (chain === undefined) {
		throw new Error(
			'no request check chain is attached to this app; build the app with createApp() from ' +
				'src/adapters/http/app.ts, which attaches one',
		);
	}
	return chain;
}
