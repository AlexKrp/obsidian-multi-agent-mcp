/**
 * The request check chain, and the app that carries it.
 *
 * ## Why this file is mostly about order
 *
 * docs/internal/credentials.md fixes the four steps and docs/internal/open-decisions.md records why:
 * each step's remedy belongs to a different actor. That makes the order a
 * contract, and a contract stated only in a comment is a contract nobody is
 * holding you to. So the order is proved the only way a comment cannot be evaded:
 * by making an *earlier* step fail and asserting that its code is the one that
 * comes back.
 *
 * Four assertions, one per adjacent pair:
 *
 * | Disabled / missing | Asserted code | Proves |
 * | --- | --- | --- |
 * | transport off, no credential | `TRANSPORT_DISABLED` | 1 before 2 |
 * | transport on, no credential, feature off | `AUTH_REQUIRED` | 2 before 3 |
 * | credential without a scope, feature off | `FEATURE_DISABLED` | 3 before 4 |
 * | credential with every scope | passes | 4 ran |
 *
 * The first row is the one docs/internal/testing.md names explicitly, and it additionally
 * asserts the authenticator was never called — a 503 that merely came *first*
 * would still be a wasted credential check, and one that echoed the token would
 * have leaked it before refusing.
 *
 * The chain is mounted on a throwaway `OpenAPIHono` inside this file rather than
 * on the one `createApp` returns. That is not a shortcut: `app.use` records an
 * `ALL *` entry in Hono's route table, and check 1 of `task contract:check`
 * compares that table against the generated document, so registering middleware
 * on the real app would fail the gate for a route that is not a route. See
 * `attachCheckChain`, which also asserts the app itself registers nothing.
 */

import { describe, expect, it } from 'vitest';
import type { Context } from 'hono';
import { OpenAPIHono } from '@hono/zod-openapi';
import { Hono } from 'hono';

import { createApp, errorHandlerFor, requireVault, resolveAppServices } from '../../src/adapters/http/app.js';
import { errorResponse, RETRY_AFTER_MS_HEADER } from '../../src/adapters/http/errors.js';
import {
	anonymousAuthenticator,
	ANONYMOUS_CALLER,
	attachCheckChain,
	bearerTokenOf,
	CHECK_STEPS,
	checkChainOf,
	clampDeadlineMs,
	coreRequirement,
	createCheckChain,
	deadlineFor,
	deadlineFromHeader,
	REQUEST_DEADLINE_MS_HEADER,
	isDeadlineSpent,
	middlewareFor,
	NO_FEATURES,
	NO_TRANSPORTS,
	type CallerIdentity,
	type CallerState,
	type ChainEnv,
	type CheckRequirement,
	type CheckRun,
	type CheckServices,
	type FeatureState,
	type RequestEnvironment,
	type TransportState,
} from '../../src/adapters/http/middleware.js';
import { SCOPES, type Scope } from '../../src/core/auth/scopes.js';
import { NO_DEPENDENCIES, type DependencyStatus } from '../../src/core/dependencies.js';
import { REQUEST_DEADLINE_MS_CEILING, REQUEST_DEADLINE_MS_DEFAULT } from '../../src/core/limits.js';
import { ANONYMOUS_CREDENTIAL_ID } from '../../src/core/ratelimit.js';
import { ApiError, type ErrorCode } from '../../src/types.js';
import type { FeatureId } from '../../src/toggles.js';

/* ------------------------------------------------------------------------- *
 * Test doubles
 * ------------------------------------------------------------------------- */

/** A clock the test moves by hand, so nothing here depends on wall time. */
function fixedEnvironment(startMs = 1_700_000_000_000): RequestEnvironment {
	const environment = {
		nowMs: startMs,
		now(): number {
			return environment.nowMs;
		},
		newRequestId(): string {
			environment.nowMs += 1;
			return `req_fixed_${environment.nowMs}`;
		},
	};
	return environment;
}

/** Records every call in order, so a test can assert what ran and in what order. */
interface Calls {
	readonly order: string[];
	record(entry: string): void;
}

function recorder(): Calls {
	const order: string[] = [];
	return {
		order,
		record(entry: string): void {
			order.push(entry);
		},
	};
}

interface StubOptions {
	readonly transportOn?: boolean;
	/** `null` means "identify nobody", which is how `AUTH_REQUIRED` is reached. */
	readonly identity?: CallerIdentity | null;
	readonly enabled?: readonly FeatureId[];
	/** Defaults to every dependency absent, which is the state before installation. */
	readonly dependencies?: DependencyStatus;
}

/** Services plus the ledger, so `createCheckChain` can take the object directly. */
interface StubServices extends CheckServices {
	readonly calls: Calls;
}

/**
 * Services whose every method records itself.
 *
 * Built out of `CheckServices` rather than a partial, so a member added to the
 * chain's dependencies fails to compile here — which is the point of the type.
 */
function stubServices(options: StubOptions = {}, calls: Calls = recorder()): StubServices {
	const transport: TransportState = {
		enabled(transportId) {
			calls.record(`transport:${transportId}`);
			return options.transportOn ?? false;
		},
	};
	const features: FeatureState = {
		enabled() {
			calls.record('features:enabled');
			return options.enabled ?? [];
		},
		dependencies() {
			calls.record('features:dependencies');
			return options.dependencies ?? NO_DEPENDENCIES;
		},
	};

	return {
		transport,
		auth: {
			async identify(presentedToken: string | null) {
				calls.record(`auth:${presentedToken === null ? 'absent' : 'presented'}`);
				return options.identity === undefined ? ANONYMOUS_CALLER : options.identity;
			},
		},
		features,
		environment: fixedEnvironment(),
		calls,
	};
}

/**
 * Every third-party plugin installed.
 *
 * A dependency-gated feature (`search`, `context`) reports
 * `INTEGRATION_UNAVAILABLE` until its plugin is present, so a test about anything
 * *after* the gate has to say the plugin is there. Left implicit it would fail with
 * the wrong code and the assertion would be testing the dependency check instead.
 */
const ALL_INSTALLED: DependencyStatus = {
	'smart-connections': true,
	templater: true,
	dataview: true,
};

/** An identity holding exactly the scopes named, so a refusal names what is missing. */
function identityWith(scopes: readonly Scope[]): CallerIdentity {
	return Object.freeze({
		credentialId: 'cred_test',
		label: 'test agent',
		tier: 'session' as const, parentId: 'cred_parent', expiresAt: null, limit: null,
		scopes: Object.freeze([...scopes]),
	});
}

/** Drive a chain directly, with no Hono involved. */
async function runChain(
	chain: ReturnType<typeof createCheckChain>,
	requirement: CheckRequirement,
	init: RequestInit = {},
): Promise<CallerState> {
	const request = new Request('http://127.0.0.1:27124/v1/note', init);
	return chain.run(chain.begin(request), request, requirement);
}

/**
 * A throwaway app with the chain mounted and one route behind it.
 *
 * Built with the same `errorHandlerFor` `createApp` registers, so what is under
 * test is the real composition rather than a hand-rolled stand-in. The `app.use`
 * here is a test's own throwaway app: `createApp`'s own route table stays empty,
 * which is what the contract gate depends on.
 */
function appWith(
	chain: ReturnType<typeof createCheckChain>,
	requirement: CheckRequirement,
): OpenAPIHono<ChainEnv> {
	const app = new OpenAPIHono<ChainEnv>();
	app.onError(errorHandlerFor(chain));
	app.use('*', middlewareFor(chain, requirement));
	app.get('/v1/note', (c) => {
		const caller = c.get('caller');
		return c.json({ ok: true, request_id: caller.requestId, credential: caller.identity.credentialId });
	});
	return app;
}

/* ------------------------------------------------------------------------- *
 * The order
 * ------------------------------------------------------------------------- */

describe('the chain', () => {
	it('declares the four documented steps, in the documented order', () => {
		// The order is data — an array on the chain — not a property of a sequence of
		// statements, so it can be read off the object rather than inferred.
		const chain = createCheckChain(stubServices());

		expect([...CHECK_STEPS]).toEqual(['transport', 'authenticate', 'feature', 'scope']);
		expect(chain.steps.map((step) => step.name)).toEqual([...CHECK_STEPS]);
	});

	it('is frozen, so nothing downstream can reorder or drop a step', () => {
		const chain = createCheckChain(stubServices());

		expect(Object.isFrozen(chain.steps)).toBe(true);
		expect(chain.steps).toHaveLength(4);
		for (const step of chain.steps) {
			expect(typeof step.run).toBe('function');
		}
	});

	it('checks the transport before it authenticates', async () => {
		// docs/internal/transport.md: a stale client pointed at a disabled listener must not
		// receive a 401 it cannot resolve. Asserted twice over — the code that comes
		// back, and the authenticator never running at all.
		const calls = recorder();
		const chain = createCheckChain(stubServices({ transportOn: false, identity: null }, calls));

		expect(await codeOf(chain, coreRequirement('rest'))).toBe('TRANSPORT_DISABLED');
		expect(calls.order).toEqual(['transport:rest']);
		expect(calls.order).not.toContain('auth:absent');
	});

	it('authenticates before it checks the feature', async () => {
		// A caller with no credential must be told so even when the route's feature is
		// off. Reporting FEATURE_DISABLED here would send an agent to ask the user to
		// flip a toggle for a request that was never authenticated at all.
		const calls = recorder();
		const chain = createCheckChain(stubServices({ transportOn: true, identity: null }, calls));

		expect(
			await codeOf(chain, { transport: 'rest', feature: 'search', scopes: ['search:read'] }),
		).toBe('AUTH_REQUIRED');
		expect(calls.order).toEqual(['transport:rest', 'auth:absent']);
	});

	it('checks the feature before it checks the scope', async () => {
		// The order docs/internal/credentials.md is most specific about: a token with perfect
		// scopes still cannot use a disabled feature, and sending the agent to obtain a
		// wider token when the fix is a toggle wastes the user's time twice.
		const calls = recorder();
		const chain = createCheckChain(
			stubServices({ transportOn: true, identity: identityWith(['vault:read']), enabled: [] }, calls),
		);

		expect(
			await codeOf(chain, { transport: 'rest', feature: 'search', scopes: ['search:read'] }),
		).toBe('FEATURE_DISABLED');
		expect(calls.order).toEqual([
			'transport:rest',
			'auth:absent',
			'features:enabled',
			'features:dependencies',
		]);
	});

	it('runs the scope check last, and it is the one that refuses a narrow credential', async () => {
		const chain = createCheckChain(stubServices({ transportOn: true, identity: identityWith(['vault:read']) }));

		expect(await codeOf(chain, coreRequirement('rest'))).toBeNull();
		expect(await codeOf(chain, { transport: 'rest', feature: null, scopes: ['vault:update'] })).toBe(
			'PERMISSION_DENIED',
		);
	});

	it('refuses to invent the state an earlier step did not establish', async () => {
		// Reached through the exported `CheckStep` surface, which is the risk: a chain
		// composed by hand without the authenticate step would otherwise reach the scope
		// check with no identity and refuse every caller with PERMISSION_DENIED — an
		// authorization error that sends the debugging entirely the wrong way.
		const chain = createCheckChain(stubServices({ transportOn: true }));
		const request = new Request('http://127.0.0.1/v1/note');
		const run: CheckRun = {
			begun: chain.begin(request),
			request,
			requirement: coreRequirement('rest'),
			deadlineAtMs: 0,
			identity: null,
			gate: null,
			featureScopes: [],
		};
		const scopeStep = chain.steps.find((step) => step.name === 'scope');

		expect(() => scopeStep?.run(run)).toThrow(/"authenticate" check did not run/);
	});
});

/* ------------------------------------------------------------------------- *
 * The four steps, one at a time
 * ------------------------------------------------------------------------- */

describe('step 1, the transport', () => {
	it('names the transport that is off', async () => {
		const chain = createCheckChain(stubServices({ transportOn: false }));

		await expect(runChain(chain, coreRequirement('mcp'))).rejects.toThrow(/MCP transport is disabled/);
		await expect(runChain(chain, coreRequirement('rest'))).rejects.toThrow(/REST transport is disabled/);
	});

	it('carries a recovery hint an agent can act on without parsing prose', async () => {
		const chain = createCheckChain(stubServices({ transportOn: false }));

		const refusal = await rejectionOf(chain, coreRequirement('rest'));

		expect(refusal.code).toBe('TRANSPORT_DISABLED');
		expect(refusal.retryable).toBe(false);
		expect(refusal.recovery).toEqual({
			action: 'enable_transport',
			tool: 'read_capabilities',
			parameters: { transport: 'rest' },
		});
	});

	it('is not retryable, because sending it again changes nothing', async () => {
		// `src/types.ts` documents the absence from `RETRYABLE_CODES` as the point: a
		// retry loop here has exactly one exit and it involves a human.
		const chain = createCheckChain(stubServices({ transportOn: false }));

		expect(new ApiError('TRANSPORT_DISABLED', 'x').retryable).toBe(false);
		expect(await codeOf(chain, coreRequirement('rest'))).toBe('TRANSPORT_DISABLED');
	});

	it('is off by default, so an app assembled with no transport state refuses', () => {
		expect(NO_TRANSPORTS.enabled('rest')).toBe(false);
		expect(NO_TRANSPORTS.enabled('mcp')).toBe(false);
	});
});

describe('step 2, authentication', () => {
	it('yields the anonymous caller in Phase 1, with no tier', async () => {
		// `tier: null` *is* the unauthenticated marker — see `CallerIdentity`. Phase 3
		// replaces only the authenticator; nothing else in the chain changes.
		const chain = createCheckChain(stubServices({ transportOn: true }));

		const state = await runChain(chain, coreRequirement('rest'));

		expect(state.identity.credentialId).toBe(ANONYMOUS_CREDENTIAL_ID);
		expect(state.identity.tier).toBeNull();
		expect(state.identity.label).toBe('anonymous');
	});

	it('holds every canonical scope, because there is no credential to restrict it with', async () => {
		const chain = createCheckChain(stubServices({ transportOn: true }));

		const state = await runChain(chain, coreRequirement('rest'));

		expect([...state.identity.scopes]).toEqual([...SCOPES]);
	});

	it('lands every unauthenticated request in one bucket, not a fresh one', async () => {
		// A per-call id would hand every anonymous request a pristine budget, which is
		// precisely the escape `src/core/ratelimit.ts` exists to close.
		expect(ANONYMOUS_CALLER.credentialId).toBe(ANONYMOUS_CREDENTIAL_ID);
		expect(await anonymousAuthenticator.identify(null)).toBe(ANONYMOUS_CALLER);
		expect(await anonymousAuthenticator.identify('aic_whatever')).toBe(ANONYMOUS_CALLER);
	});

	it('refuses with AUTH_REQUIRED when the authenticator identifies nobody', async () => {
		const chain = createCheckChain(stubServices({ transportOn: true, identity: null }));

		const refusal = await rejectionOf(chain, coreRequirement('rest'));

		expect(refusal.code).toBe('AUTH_REQUIRED');
		expect(refusal.retryable).toBe(false);
	});

	it('says nothing about whether a token was presented, so it cannot be probed', async () => {
		// Present-and-wrong and absent-and-wrong are the same answer. An operator can
		// tell them apart from the audit counts; an attacker must not be able to.
		const chain = createCheckChain(stubServices({ transportOn: true, identity: null }));
		const withToken = { headers: { authorization: 'Bearer aic_not_a_real_token' } };

		expect(await codeOf(chain, coreRequirement('rest'))).toBe('AUTH_REQUIRED');
		expect(await codeOf(chain, coreRequirement('rest'), withToken)).toBe('AUTH_REQUIRED');

		const refusal = await rejectionOf(chain, coreRequirement('rest'), withToken);
		expect(refusal.message).not.toContain('aic_not_a_real_token');
	});

	it('reads the token out of the Authorization header and nowhere else', async () => {
		const seen: Array<string | null> = [];
		const chain = createCheckChain({
			...stubServices({ transportOn: true }),
			auth: {
				async identify(token) {
					seen.push(token);
					return ANONYMOUS_CALLER;
				},
			},
		});

		await runChain(chain, coreRequirement('rest'), { headers: { authorization: 'Bearer aic_7f3a' } });

		expect(seen).toEqual(['aic_7f3a']);
	});

	it('collapses every unusable Authorization header to "no token"', () => {
		// Three distinguishable cases, one answer: the caller must not be able to learn
		// which one it was, and an operator learns it from the audit counts.
		expect(bearerTokenOf(new Request('http://127.0.0.1/'))).toBeNull();
		expect(bearerTokenOf(new Request('http://127.0.0.1/', { headers: { authorization: 'Basic abc' } }))).toBeNull();
		expect(bearerTokenOf(new Request('http://127.0.0.1/', { headers: { authorization: 'Bearer' } }))).toBeNull();
		expect(bearerTokenOf(new Request('http://127.0.0.1/', { headers: { authorization: 'Bearer   ' } }))).toBeNull();
	});

	it('accepts the scheme case-insensitively, because RFC 7235 says it is', () => {
		expect(bearerTokenOf(new Request('http://127.0.0.1/', { headers: { authorization: 'bearer aic_x' } }))).toBe(
			'aic_x',
		);
		expect(bearerTokenOf(new Request('http://127.0.0.1/', { headers: { authorization: 'BEARER aic_y' } }))).toBe(
			'aic_y',
		);
	});
});

describe('step 3, the feature gate', () => {
	it('passes a core route, and still publishes the gate state for it', async () => {
		// A core route is not a toggle. Inventing a fake feature to hold three scopes is
		// what `src/core/auth/scopes.ts` explains the design avoids.
		const chain = createCheckChain(stubServices({ transportOn: true }));

		const state = await runChain(chain, coreRequirement('rest'));

		expect(state.gate).toEqual({ enabled: [], dependencies: NO_DEPENDENCIES });
	});

	it('passes a feature route whose toggle is on', async () => {
		const chain = createCheckChain(
			stubServices({
				transportOn: true,
				enabled: ['search'],
				dependencies: ALL_INSTALLED,
				identity: identityWith(['search:read']),
			}),
		);

		expect(await codeOf(chain, { transport: 'rest', feature: 'search', scopes: ['search:read'] })).toBeNull();
	});

	it('names the feature and its toggle in FEATURE_DISABLED, via the core gate', async () => {
		const chain = createCheckChain(stubServices({ transportOn: true, enabled: [] }));

		const refusal = await rejectionOf(chain, { transport: 'rest', feature: 'search', scopes: [] });

		expect(refusal.code).toBe('FEATURE_DISABLED');
		expect(refusal.message).toContain('Semantic search');
		expect(refusal.recovery).toEqual({
			action: 'enable_feature',
			tool: 'read_capabilities',
			parameters: { feature: 'search' },
		});
	});

	it('reports a missing dependency as INTEGRATION_UNAVAILABLE rather than a 500', async () => {
		// AGENTS.md rule 8. The toggle is on, so the feature exists; the plugin it needs
		// is not installed, which is a different condition with a different remedy.
		const chain = createCheckChain(
			stubServices({ transportOn: true, enabled: ['search'], identity: identityWith(['search:read']) }),
		);

		expect(await codeOf(chain, { transport: 'rest', feature: 'search', scopes: ['search:read'] })).toBe(
			'INTEGRATION_UNAVAILABLE',
		);
	});

	it('checks the toggle before its dependencies, so a disabled feature is not called unresolvable', async () => {
		const chain = createCheckChain(stubServices({ transportOn: true, enabled: [] }));

		expect(await codeOf(chain, { transport: 'rest', feature: 'search', scopes: ['search:read'] })).toBe(
			'FEATURE_DISABLED',
		);
	});

	it('requires the feature toggle’s own scopes, not only the route’s', async () => {
		// `context` declares `vault:read` and `search:read`. A route that declared only
		// the first must not be able to widen itself by under-declaring.
		const chain = createCheckChain(
			stubServices({
				transportOn: true,
				enabled: ['context'],
				dependencies: ALL_INSTALLED,
				identity: identityWith(['vault:read']),
			}),
		);

		expect(await codeOf(chain, { transport: 'rest', feature: 'context', scopes: ['vault:read'] })).toBe(
			'PERMISSION_DENIED',
		);
	});

	it('does not repeat a scope the route and the toggle both require', async () => {
		const chain = createCheckChain(
			stubServices({
				transportOn: true,
				enabled: ['context'],
				dependencies: ALL_INSTALLED,
				identity: identityWith(['vault:read']),
			}),
		);

		const refusal = await rejectionOf(chain, {
			transport: 'rest',
			feature: 'context',
			scopes: ['vault:read', 'search:read'],
		});

		// `search:read` is named once, not twice — a duplicate in a refusal reads as a
		// bug in the API rather than as a scope the user has to select.
		expect(refusal.details).toEqual({ missing_scopes: ['search:read'] });
	});
});

describe('step 4, the scope check', () => {
	it('names exactly the missing scopes, in the order they were required', async () => {
		const chain = createCheckChain(stubServices({ transportOn: true, identity: identityWith(['vault:read']) }));

		const refusal = await rejectionOf(chain, {
			transport: 'rest',
			feature: null,
			scopes: ['vault:read', 'metadata:write', 'links:read'],
		});

		expect(refusal.code).toBe('PERMISSION_DENIED');
		expect(refusal.retryable).toBe(false);
		expect(refusal.recovery).toEqual({
			action: 'mint_credential',
			parameters: { scopes: ['metadata:write', 'links:read'] },
		});
		expect(refusal.message).toContain('metadata:write, links:read');
	});

	it('points at the settings UI, because no endpoint can mint a credential', async () => {
		// docs/internal/credentials.md rules out a token issuance endpoint on self-escalation
		// grounds, so `mint_credential` is an action a human performs.
		const chain = createCheckChain(stubServices({ transportOn: true, identity: identityWith([]) }));

		const refusal = await rejectionOf(chain, {
			transport: 'rest',
			feature: null,
			scopes: ['vault:delete'],
		});

		expect(refusal.recovery?.action).toBe('mint_credential');
	});

	it('passes when the caller holds everything the route requires', async () => {
		const chain = createCheckChain(
			stubServices({ transportOn: true, identity: identityWith(['vault:read', 'links:read']) }),
		);

		const state = await runChain(chain, {
			transport: 'rest',
			feature: null,
			scopes: ['vault:read', 'links:read'],
		});

		expect(state.identity.scopes).toContain('links:read');
	});

	it('passes a route that requires no credential at all', async () => {
		// `GET /v1/capabilities` is public. A scope check that refused it would make the
		// API undiscoverable, which is the one thing docs/internal/agent-tools.md forbids.
		const chain = createCheckChain(stubServices({ transportOn: true, identity: identityWith([]) }));

		expect(await codeOf(chain, coreRequirement('rest'))).toBeNull();
	});
});

/* ------------------------------------------------------------------------- *
 * Request id and deadline
 * ------------------------------------------------------------------------- */

describe('the correlation id and the deadline', () => {
	it('publishes one id per request, and it is the one in every response', async () => {
		const chain = createCheckChain(stubServices({ transportOn: true }));

		const first = await runChain(chain, coreRequirement('rest'));
		const second = await runChain(chain, coreRequirement('rest'));

		expect(first.requestId).not.toBe(second.requestId);
		expect(first.envelope).toEqual({ requestId: first.requestId });
	});

	it('reports the id even when the request never authenticated', async () => {
		// A refused request is still a request somebody has to correlate, so `begin()`
		// runs before any step and the id exists independently of the outcome.
		const app = appWith(
			createCheckChain(stubServices({ transportOn: false, identity: null })),
			coreRequirement('rest'),
		);

		const response = await app.request('/v1/note');

		expect(response.status).toBe(503);
		const body = (await response.json()) as {
			ok: boolean;
			error: { code: string };
			meta: { request_id: string };
		};
		expect(body.ok).toBe(false);
		expect(body.error.code).toBe('TRANSPORT_DISABLED');
		expect(body.meta.request_id).toMatch(/^req_fixed_\d+$/);
	});

	it('derives the deadline from the injected clock, reading it once', async () => {
		let reads = 0;
		const chain = createCheckChain({
			...stubServices({ transportOn: true }),
			environment: {
				now() {
					reads += 1;
					return 1_000;
				},
				newRequestId: () => 'req_once',
			},
		});

		const state = await runChain(chain, coreRequirement('rest'));

		expect(reads).toBe(1);
		expect(state.startedAtMs).toBe(1_000);
		expect(state.deadlineAtMs).toBe(1_000 + REQUEST_DEADLINE_MS_DEFAULT);
	});

	it('defaults the deadline to the published default', () => {
		expect(clampDeadlineMs(REQUEST_DEADLINE_MS_DEFAULT)).toBe(REQUEST_DEADLINE_MS_DEFAULT);
		expect(deadlineFor(0)).toBe(REQUEST_DEADLINE_MS_DEFAULT);
		expect(deadlineFor(0, 1234)).toBe(1234);
	});

	it('clamps a requested deadline to the published ceiling rather than honouring it', () => {
		// `src/core/limits.ts` is explicit: the ceiling bounds the user's event loop, it
		// is not negotiated per request.
		expect(clampDeadlineMs(REQUEST_DEADLINE_MS_CEILING * 10)).toBe(REQUEST_DEADLINE_MS_CEILING);
		expect(deadlineFor(0, REQUEST_DEADLINE_MS_CEILING + 1)).toBe(REQUEST_DEADLINE_MS_CEILING);
	});

	it('refuses a deadline of zero or less, and never produces NaN', () => {
		// A deadline that can never be reached is not a deadline: every comparison with
		// `NaN` is false, so the scan would run unbounded.
		expect(clampDeadlineMs(0)).toBe(1);
		expect(clampDeadlineMs(-500)).toBe(1);
		expect(clampDeadlineMs(Number.NaN)).toBe(REQUEST_DEADLINE_MS_DEFAULT);
		expect(clampDeadlineMs(Number.POSITIVE_INFINITY)).toBe(REQUEST_DEADLINE_MS_DEFAULT);
		expect(Number.isFinite(deadlineFor(0, Number.NaN))).toBe(true);
	});

	it('rounds a fractional deadline up, so it cannot shorten what it was asked for', () => {
		expect(clampDeadlineMs(1.2)).toBe(2);
	});

	it('answers the abort predicate as a pure function of the two numbers', () => {
		// Cooperative, never a timer: docs/internal/concurrency.md checks the deadline per batch,
		// and `RequestGuard.shouldContinue()` asks the same question of a different
		// deadline with the same shape.
		expect(isDeadlineSpent(1_000, 999)).toBe(false);
		expect(isDeadlineSpent(1_000, 1_000)).toBe(true);
		expect(isDeadlineSpent(1_000, 1_001)).toBe(true);
	});
});

/* ------------------------------------------------------------------------- *
 * Through Hono
 * ------------------------------------------------------------------------- */

describe('the mounted chain', () => {
	it('answers TRANSPORT_DISABLED, not AUTH_REQUIRED, to a request with no credential', async () => {
		// The scenario docs/internal/testing.md names. A misconfigured client gets the error it
		// can act on — turn the listener on — instead of a 401 it cannot resolve.
		const calls = recorder();
		const chain = createCheckChain(stubServices({ transportOn: false, identity: null }, calls));
		const app = appWith(chain, coreRequirement('rest'));

		const response = await app.request('/v1/note');

		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({ error: { code: 'TRANSPORT_DISABLED' } });
		// The credential was never looked at, so a token in the header cannot have
		// reached a comparison, a log, or an audit record.
		expect(calls.order).toEqual(['transport:rest']);
	});

	it('reaches the route, and the route sees the state the chain published', async () => {
		const app = appWith(createCheckChain(stubServices({ transportOn: true })), coreRequirement('rest'));

		const response = await app.request('/v1/note');
		const body = (await response.json()) as { request_id: string; credential: string };

		expect(response.status).toBe(200);
		expect(body.credential).toBe(ANONYMOUS_CREDENTIAL_ID);
		expect(body.request_id).toMatch(/^req_fixed_\d+$/);
	});

	it('turns a handler that throws something we did not raise into the one envelope', async () => {
		// A third-party exception must not choose its own status or message on its way
		// out — the reference project forwarded raw `e.message` from four plugins.
		const chain = createCheckChain(stubServices({ transportOn: true }));
		const app = new OpenAPIHono<ChainEnv>();
		// The error handler is part of the composition, not an optional extra: without
		// it Hono's default answers a thrown error as `text/plain`, and the point of
		// this test is that a third-party throw reaches the client as our envelope.
		app.onError(errorHandlerFor(chain));
		app.use('*', middlewareFor(chain, coreRequirement('rest')));
		app.get('/v1/note', () => {
			throw new Error('Templater: template /Users/someone/Vault/tpl.md not found');
		});

		const response = await app.request('/v1/note');
		const serialised = await response.text();

		expect(response.status).toBe(500);
		expect(serialised).not.toContain('Templater');
		expect(serialised).not.toContain('/Users/someone');
		expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
	});

	it('carries a retry hint through to the headers of a refusal', async () => {
		const chain = createCheckChain({
			...stubServices({ transportOn: true }),
			auth: {
				async identify() {
					throw new ApiError('RATE_LIMITED', 'Too many concurrent scans.', {
						retryable: true,
						details: { retry_after_ms: 250, scope: 'in_flight_cap' },
					});
				},
			},
		});
		const app = appWith(chain, coreRequirement('rest'));

		const response = await app.request('/v1/note');

		expect(response.status).toBe(429);
		expect(response.headers.get(RETRY_AFTER_MS_HEADER)).toBe('250');
	});

	it('produces the same body shape the error boundary produces on its own', async () => {
		// One envelope, one place that builds it: the middleware must not have its own
		// idea of what a failure looks like.
		const app = appWith(createCheckChain(stubServices({ transportOn: false })), coreRequirement('rest'));

		const throughHono = (await (await app.request('/v1/note')).json()) as Record<string, unknown>;
		const direct = (await errorResponse(
			new ApiError('TRANSPORT_DISABLED', 'The REST transport is disabled.'),
			{ requestId: 'req_fixed_1' },
		).json()) as Record<string, unknown>;

		expect(Object.keys(throughHono)).toEqual(Object.keys(direct));
		expect(Object.keys(throughHono['error'] as object)).toEqual(Object.keys(direct['error'] as object));
	});
});

/* ------------------------------------------------------------------------- *
 * The app
 * ------------------------------------------------------------------------- */

describe('the app', () => {
	it('carries a check chain, so it is never a bag of routes with no checks in front of them', () => {
		const app = createApp({});

		expect(checkChainOf(app).steps.map((step) => step.name)).toEqual([...CHECK_STEPS]);
	});

	it('registers middleware that check 1 of the contract gate exempts by design', () => {
		// `app.use('*', …)` records an `ALL *` entry in Hono's route table, and `ALL` is not an
		// OpenAPI method — so it can never appear in the document, and a route check that did not
		// exempt it would report the API's own middleware as a route with no schema. That is why
		// the check chain travels on each route's `middleware` list instead; see
		// `attachCheckChain` and `routes/mount.ts`.
		//
		// **The only `ALL` entry is the response-header middleware.** `guardRequestBody` used to
		// be an app-level one too, which meant it read and parsed every body ahead of transport,
		// authentication, feature and scope, and its refusals escaped unjournalled because the
		// reporter is published downstream of it. It is now composed by `middlewareFor`, after
		// the chain passes and before the handler — still early enough for the cap, since the
		// property that made it app-level was "before the handler", not "before the routes".
		// See `docs/internal/audit-hono-http.md` HTTP-001.
		//
		// `vaultResponseHeaders` (HTTP-005) genuinely belongs at the app: it sets headers on
		// refusals and not-founds too, which per-route registration would miss.
		const routes = createApp({}).routes;
		const operations = routes.filter((route) => route.method !== 'ALL');
		const middleware = routes.filter((route) => route.method === 'ALL');

		expect(middleware).toHaveLength(1);
		expect(operations.length).toBeGreaterThan(0);
		// Nothing that is not `ALL` may reach the document check unexamined. A future
		// `app.get(...)` would land here and be caught by check 1, not silently exempted.
		expect(operations.every((route) => route.path.startsWith('/v1/'))).toBe(true);
	});

	it('reads no service while it is being assembled', () => {
		// The generated contract must be a pure function of the registered routes. A
		// composition step that called `features.enabled()` here would put one
		// installation's toggle state into `api/openapi.json`.
		const refuse = (): never => {
			throw new Error('a service was read at registration time');
		};
		const poisoned = {
			transport: { enabled: refuse },
			auth: { identify: async () => refuse() },
			features: { enabled: refuse, dependencies: refuse },
			environment: { now: refuse, newRequestId: refuse },
		};

		expect(() => createApp(poisoned)).not.toThrow();
		expect(checkChainOf(createApp(poisoned)).steps).toHaveLength(4);
	});

	it('says which function builds a chain when one is missing', () => {
		expect(() => checkChainOf({})).toThrow(/createApp/);
	});

	it('attaches a chain to an app, and refuses to swap it afterwards', () => {
		const app = new OpenAPIHono();
		const chain = createCheckChain(stubServices());

		expect(attachCheckChain(app, chain)).toBe(app);
		expect(checkChainOf(app)).toBe(chain);
		// Swapping would silently change which checks run in front of which route.
		expect(() => attachCheckChain(app, createCheckChain(stubServices()))).toThrow();
	});

	it('refuses every request when assembled with no services at all', async () => {
		// The safe direction: a missing composition must not become a live endpoint.
		const chain = checkChainOf(createApp({}));

		expect(await codeOf(chain, coreRequirement('rest'))).toBe('TRANSPORT_DISABLED');
	});
});

describe('the resolved services', () => {
	it('defaults to the state a user gets before any deliberate act', () => {
		// docs/internal/transport.md: both axes default to off. An app assembled from `{}` is
		// therefore an app with nothing switched on.
		const resolved = resolveAppServices({});

		expect(resolved.transport).toBe(NO_TRANSPORTS);
		expect(resolved.auth).toBe(anonymousAuthenticator);
		expect(resolved.features).toBe(NO_FEATURES);
		expect(resolved.features.enabled()).toEqual([]);
		expect(resolved.features.dependencies()).toEqual(NO_DEPENDENCIES);
		expect(resolved.vault).toBeNull();
	});

	it('keeps what it is given', () => {
		const services = stubServices({ transportOn: true });
		const resolved = resolveAppServices(services);

		expect(resolved.transport).toBe(services.transport);
		expect(resolved.auth).toBe(services.auth);
		expect(resolved.features).toBe(services.features);
		expect(resolved.environment).toBe(services.environment);
	});

	it('reports a missing vault as a server fault, never as an empty vault', () => {
		// A stand-in port that answered "nothing found" would turn a missing composition
		// into `NOTE_NOT_FOUND` and send an agent looking for a note that is right there.
		const resolved = resolveAppServices({});

		expect(() => requireVault(resolved)).toThrow(ApiError);

		try {
			requireVault(resolved);
			expect.unreachable('expected a refusal');
		} catch (error: unknown) {
			if (!(error instanceof ApiError)) {
				throw error;
			}
			expect(error.code).toBe('INTERNAL_ERROR');
			expect(error.retryable).toBe(false);
		}
	});
});

/* ------------------------------------------------------------------------- *
 * Local helpers, declared last so the assertions above read as assertions
 * ------------------------------------------------------------------------- */

/** The code a chain refuses with, or `null` when it does not refuse. */
async function codeOf(
	chain: ReturnType<typeof createCheckChain>,
	requirement: CheckRequirement,
	init: RequestInit = {},
): Promise<ErrorCode | null> {
	const refusal = await rejectionOrNull(chain, requirement, init);
	return refusal === null ? null : refusal.code;
}

/** The `ApiError` a chain refuses with, for assertions about its contents. */
async function rejectionOf(
	chain: ReturnType<typeof createCheckChain>,
	requirement: CheckRequirement,
	init: RequestInit = {},
): Promise<ApiError> {
	const refusal = await rejectionOrNull(chain, requirement, init);
	if (refusal === null) {
		throw new Error(`the chain accepted a request it should have refused: ${requirement.feature ?? 'core'}`);
	}
	return refusal;
}

async function rejectionOrNull(
	chain: ReturnType<typeof createCheckChain>,
	requirement: CheckRequirement,
	init: RequestInit,
): Promise<ApiError | null> {
	try {
		await runChain(chain, requirement, init);
		return null;
	} catch (error: unknown) {
		if (error instanceof ApiError) {
			return error;
		}
		throw error;
	}
}

/**
 * A refusal is attributed to the credential that was refused.
 *
 * `docs/internal/audit-repository.md` R-007: `middlewareFor` assigned its `identity` local only
 * after `chain.run` *returned*, and a scope refusal throws out of it. So a caller that
 * authenticated and was then denied was journalled as `actor_id: "anonymous"` — losing
 * the one thing the journal exists to answer, and losing it silently.
 *
 * Invisible while Phase 1's authenticator returns the anonymous caller for everyone,
 * which is exactly why it needed a real identity to be caught.
 */
describe('attribution on the refusal path', () => {
	it('reports the authenticated credential when the scope step refuses', async () => {
		// No feature gate in this requirement, so the scope step is the only thing that can
		// refuse — which is what makes the failure under test about attribution and not about
		// which gate fired.
		const services = stubServices({ transportOn: true, identity: identityWith(['search:read']) });
		const chain = createCheckChain(services);

		const reported: { credentialId: string | null; code: string }[] = [];
		const app = new Hono();
		app.use(
			'*',
			middlewareFor(
				chain,
				{ transport: 'rest', feature: null, scopes: ['vault:read'] },
				{
					observe: (refusal) => {
						// `identity` is what `actorOf` turns into `actor_id` in the journal.
						reported.push({
							credentialId: refusal.identity?.credentialId ?? null,
							code: refusal.error.code,
						});
					},
				},
			),
		);
		app.get('/', (c: Context) => c.text('ok'));

		const response = await app.request('/', {
			headers: { authorization: 'Bearer token' },
		});

		expect(response.status).toBe(403);
		expect(reported).toHaveLength(1);
		expect(reported[0]?.code).toBe('PERMISSION_DENIED');
		// Not `null` — that is the whole finding. Before R-007 this was the anonymous
		// credential, whatever the caller actually presented.
		expect(reported[0]?.credentialId).toBe('cred_test');
	});

	it('still reports nothing established for a refusal before authentication', async () => {
		const services = stubServices({ transportOn: true, identity: null });
		const chain = createCheckChain(services);

		const reported: { credentialId: string | null; code: string }[] = [];
		const app = new Hono();
		app.use(
			'*',
			middlewareFor(
				chain,
				{ transport: 'rest', feature: null, scopes: ['vault:read'] },
				{
					observe: (refusal) => {
						reported.push({
							credentialId: refusal.identity?.credentialId ?? null,
							code: refusal.error.code,
						});
					},
				},
			),
		);
		app.get('/', (c: Context) => c.text('ok'));

		const response = await app.request('/');

		expect(response.status).toBe(401);
		expect(reported[0]?.code).toBe('AUTH_REQUIRED');
		// No identity was ever established, so `null` is the truthful answer here — the two
		// cases must not look alike.
		expect(reported[0]?.credentialId).toBeNull();
	});
});

/**
 * A requirement can carry the caller's deadline, not only a fixed one.
 *
 * `docs/internal/audit-hono-http.md` HTTP-003: `CheckRequirement.deadlineMs` was declared, read by
 * `deadlineFor`, and never set by any registration — so `/v1/capabilities` advertised a
 * `default`/`ceiling` pair no caller could move, and A16's pre-filter stop, which watches
 * `stopReason()`, could never see a deadline.
 *
 * The header rather than a body field, because all three routes that take one are `POST`s
 * whose body is read *after* the chain; reading it here would consume the stream the body
 * guard exists to protect.
 */
describe('the requested deadline', () => {
	const requirement = {
		transport: 'rest' as const,
		feature: null,
		scopes: Object.freeze([]),
		deadlineMs: deadlineFromHeader(REQUEST_DEADLINE_MS_HEADER),
	};

	it('reads a caller-supplied deadline from the header', () => {
		const read = deadlineFromHeader(REQUEST_DEADLINE_MS_HEADER);

		expect(read(new Request('http://x/', { headers: { request_deadline_ms: '1234' } }))).toBe(1234);
	});

	it('reads nothing when the header is absent or blank', () => {
		const read = deadlineFromHeader(REQUEST_DEADLINE_MS_HEADER);

		expect(read(new Request('http://x/'))).toBeUndefined();
		expect(
			read(new Request('http://x/', { headers: { request_deadline_ms: '   ' } })),
		).toBeUndefined();
	});

	it('reads nothing from a value it cannot parse, so the chain falls back to the default', () => {
		const read = deadlineFromHeader(REQUEST_DEADLINE_MS_HEADER);

		expect(read(new Request('http://x/', { headers: { request_deadline_ms: 'soon' } }))).toBeUndefined();
		expect(read(new Request('http://x/', { headers: { request_deadline_ms: '1e' } }))).toBeUndefined();

		// **A hex literal is not an error.** `Number('0x10')` is 16, and the generated
		// validator coerces the same way, so accepting it is what keeps the chain and the
		// document telling the caller the same thing about the same header.
		expect(read(new Request('http://x/', { headers: { request_deadline_ms: '0x10' } }))).toBe(16);
	});

	it('clamps whatever it read into the published range', () => {
		// The clamp is what stops a caller buying unbounded work, or making the API do
		// nothing, by sending a huge value or a negative one.
		expect(clampDeadlineMs(1_000_000)).toBe(REQUEST_DEADLINE_MS_CEILING);
		expect(clampDeadlineMs(-5)).toBe(1);
		expect(clampDeadlineMs(0)).toBe(1);
		expect(clampDeadlineMs(Number.NaN)).toBe(REQUEST_DEADLINE_MS_DEFAULT);
	});

	it('turns a resolved deadline into the absolute instant work must stop by', () => {
		expect(deadlineFor(1_000, 500)).toBe(1_500);
		// Absent means the published default, which is what every pre-A21 request got.
		expect(deadlineFor(1_000)).toBe(1_000 + REQUEST_DEADLINE_MS_DEFAULT);
	});

	it('reaches the run the chain built, rather than only being readable in isolation', async () => {
		const chain = createCheckChain(stubServices({ transportOn: true }));
		const request = new Request('http://127.0.0.1:27124/v1/search/text', {
			headers: { request_deadline_ms: '1234' },
		});
		const begun = chain.begin(request);
		await chain
			.run(begun, request, requirement)
			.then((caller) => {
				// The caller state carries the same absolute instant the scan loop is given,
				// so this is the value a request actually runs under.
				expect(caller.deadlineAtMs).toBe(begun.startedAtMs + 1234);
			})
			.catch(() => {
				expect.unreachable('a scope-less requirement should not refuse');
			});
	});
});
