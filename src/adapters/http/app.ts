/**
 * The HTTP adapter's app assembly.
 *
 * The app is built from injected core services rather than reaching for the
 * plugin, so this module and everything it imports can be bundled, executed, and
 * tested with no Obsidian runtime. That is the same rule `src/core/` follows, and
 * it is what lets the contract document be generated from a command line instead
 * of from inside a running editor.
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
 *
 * ## What T12 added, and what it is still waiting for
 *
 * Three routes are registered, each with a schema. Two of the services they need beyond the
 * check chain have safe stand-ins, and each is reported as something a later task must compose
 * for real:
 *
 * | Seam | Stand-in | Composed by |
 * | --- | --- | --- |
 * | `runtime` | `NO_RUNTIME` — zero scans, revision zero | T15, the first scanner |
 * | `pluginVersion` | `UNKNOWN_PLUGIN_VERSION` | T17, from `this.manifest.version` |
 *
 * Neither stand-in is a lie in a Phase 1 build: no scan runs, nothing writes, and an app
 * assembled without a manifest genuinely does not know its own version. Both are honest *only*
 * because nothing in this build produces the values they would otherwise report — a stand-in
 * that answered from the wrong source would be worse than no stand-in at all.
 *
 * `journal` is the third seam and is **not** a stand-in: it is core's `ChangeJournal`, and this
 * adapter adds no behaviour to it. A journal of this adapter's own would be the defect
 * docs/internal/architecture.md's layering rules exist to prevent — two sequences, and an undo that
 * could not order them.
 */

import { OpenAPIHono, type OpenAPIHonoOptions } from '@hono/zod-openapi';
import type { Context, Next } from 'hono';
import type { Env } from 'hono';

import { ApiError } from '../../errors.js';
import type { CredentialStore } from '../../core/auth/credentials.js';
import type { ChangeService } from '../../core/changes/service.js';
import { ChangeJournal } from '../../core/journal.js';
import { NO_LOG, type ApiLog } from '../../core/log.js';
import { nfcNormalise, type PathNormaliser } from '../../core/vault/paths.js';
import type { AppPort, DataviewPort, SemanticPort, VaultPorts } from '../../core/vault/ports.js';
import { errorResponse, invalidArgumentFromValidation } from './errors.js';
import { NO_RUNTIME, type RuntimeStatus } from './runtime.js';
import { registerCapabilities } from './routes/capabilities.js';
import { registerAudit } from './routes/audit.js';
import { registerBrowse } from './routes/browse.js';
import { registerChanges } from './routes/changes.js';
import { registerDataview } from './routes/dataview.js';
import { registerHealth } from './routes/health.js';
import { registerNoteLinks } from './routes/links.js';
import { registerSearchRoutes } from './routes/search.js';
import { registerSearchStatus } from './routes/search-status.js';
import { registerSemantic } from './routes/semantic.js';
import { registerSessions } from './routes/sessions.js';
import { registerContext } from './routes/context.js';
import type { SearchRuntime } from './routes/search-runtime.js';
import { logRequest } from './routes/mount.js';
import { registerNote } from './routes/note.js';
import { registerNoteProperties } from './routes/properties.js';
import { registerNoteStructure } from './routes/structure.js';
import { registerRevision } from './routes/revision.js';
import {
	anonymousAuthenticator,
	attachCheckChain,
	createCheckChain,
	logFailure,
	NO_FEATURES,
	NO_TRANSPORTS,
	systemEnvironment,
	type Authenticator,
	type CheckChain,
	type CheckServices,
	type FeatureState,
	type RequestEnvironment,
	type RequestVariables,
	type TransportState,
	type TransportId,
} from './middleware.js';

/**
 * The version reported when nothing has told the app what it is.
 *
 * Not `0.0.0`. That string is `manifest.json`'s current value, and reusing it as a
 * fallback would mean an app assembled without a manifest reports a *specific*
 * version that may be wrong — and an agent comparing `plugin_version` against a
 * release note is exactly the use that would be misled. `"unknown"` cannot be
 * mistaken for a release.
 */
export const UNKNOWN_PLUGIN_VERSION = 'unknown';

/** The part of the credential store the routes use. */
export type SessionService = Pick<CredentialStore, 'open' | 'recordRead' | 'recordWrite'>;

/** The security scheme every operation but discovery uses. */
export const BEARER_SCHEME = 'bearerAuth';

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
	/** The transport this instance answers for, `rest` unless the MCP adapter owns it. */
	readonly serves?: TransportId;
	/** Where failures are explained to the user. Absent, nothing is written. */
	readonly log?: ApiLog;
	/** Who a token belongs to. The default lets everyone in, for the document generator and tests. */
	readonly auth?: Authenticator;
	/** Where sessions are opened and their reads counted. The same object as `auth` in a real install. */
	readonly sessions?: SessionService;
	/** Changing notes. Absent only where nothing may be changed, such as when the document is generated. */
	readonly changes?: ChangeService;
	/** The running app: folders, the daily note, and open tabs. Absent means the routes that need it answer `INTERNAL_ERROR`. */
	readonly obsidian?: AppPort;
	/** The semantic index. Absent means semantic search answers `INTERNAL_ERROR`. */
	readonly semantic?: SemanticPort;
	/** The Dataview plugin. Absent means its queries answer `INTERNAL_ERROR`. */
	readonly dataview?: DataviewPort;
	/** Toggle state and third-party plugin availability. */
	readonly features?: FeatureState;
	/** The clock and the correlation-id source. */
	readonly environment?: RequestEnvironment;
	/**
	 * Where refused requests are recorded. Read by `GET /v1/audit`.
	 *
	 * Core's `ChangeJournal`, not a port of this adapter's own: docs/internal/architecture.md puts
	 * the audit journal in core, and a second journal in the adapter would give the MCP
	 * adapter (Phase 5) a choice between two sequences and an undo that could not order
	 * them. The concrete class is accepted rather than an interface because the adapter adds
	 * no behaviour to it — there is nothing to substitute in a test that a real instance does
	 * not already do.
	 */
	readonly journal?: ChangeJournal;
	/** The in-flight scan count and the vault revision. See `runtime.ts`. */
	readonly runtime?: RuntimeStatus;
	/**
	 * The normal form every caller-supplied path goes through.
	 *
	 * `normalizeVaultPath` requires this argument rather than defaulting it, and
	 * `src/core/vault/paths.ts` says why: "so that the normal form in force is visible at every
	 * call site and TypeScript refuses a caller who has not decided which one they mean." Four
	 * note-read routes each pass it, so defaulting it *here* — once, at composition — is what makes
	 * those four call sites agree about what form the vault is addressed in.
	 *
	 * Defaults to `nfcNormalise`, which `paths.ts` documents as the default and which a probe
	 * against a disposable vault on Obsidian 1.13.7 has now confirmed: the index is entirely NFC
	 * and writes normalise to it, so this and `obsidianNormalise` agree. `src/main.ts` overrides
	 * it with `obsidianNormalise` to delegate to the real thing rather than to our prediction of
	 * it — now a preference rather than a risk, because the probe says the two are the same.
	 *
	 * Both sides of the boundary must still be able to name the form they are using, which is
	 * exactly the disagreement a silent default would cause. And the required argument stays
	 * required: the probe found Obsidian does *not* normalise a caller's string on read, so a
	 * caller passing a decomposed path would get a silent miss without this.
	 */
	readonly pathNormaliser?: PathNormaliser;
	/**
	 * The plugin's own version, from `manifest.json`.
	 *
	 * Not read from `package.json`: that is release metadata and it moves with a
	 * release, while this is what `GET /v1/capabilities` reports to an agent.
	 * `src/main.ts` passes `this.manifest.version`.
	 */
	readonly pluginVersion?: string;
	/**
	 * What the search routes need that a note read does not: a matcher, the shared result
	 * caches, and per-request admission.
	 *
	 * **Optional and `null`-defaulted rather than defaulted to stand-ins.** A cache that reported
	 * `noResultCache` would make `meta.scan.result_cache` say "miss" for every request, which is
	 * true but hides a missing composition; a matcher with no real implementation would score
	 * differently from the one that ships. `requireSearchRuntime` turns the absence into one loud
	 * `INTERNAL_ERROR` naming the gap, which is the same treatment `requireVault` gives the vault
	 * ports and for the same reason.
	 *
	 * It is a single member rather than four because all four are composed together in
	 * `src/main.ts` from the same limits and the same runtime; four optional members would mean four
	 * defaults to keep honest and four ways to compose half of them.
	 */
	readonly search?: SearchRuntime | null;
	/**
	 * How a request yields the event loop mid-scan.
	 *
	 * A seam rather than a direct `setTimeout` because `docs/internal/concurrency.md`'s cooperative yielding
	 * is a policy the host owns: Obsidian is a single event loop the user is typing on, so the yield
	 * has to be a real macrotask boundary. It is also what makes a scan's deadline and its rate-limit
	 * check reachable, since both are observed between batches.
	 */
	readonly yieldToEventLoop?: () => Promise<void>;
}

/**
 * `AppServices` after resolution: every member present.
 *
 * The chain's own `CheckServices` plus the vault ports, which the chain does not
 * read. Extending rather than restating the four, so a member added to the chain's
 * dependencies cannot be forgotten here.
 */
export interface ResolvedAppServices extends CheckServices {
	readonly sessions: SessionService | null;
	readonly changes: ChangeService | null;
	readonly obsidian: AppPort | null;
	readonly semantic: SemanticPort | null;
	readonly dataview: DataviewPort | null;
	readonly vault: VaultPorts | null;
	readonly journal: ChangeJournal;
	readonly log: ApiLog;
	readonly runtime: RuntimeStatus;
	readonly pluginVersion: string;
	readonly pathNormaliser: PathNormaliser;
	readonly search: SearchRuntime | null;
	readonly yieldToEventLoop: () => Promise<void>;
}

/**
 * Resolve the tolerant outer shape into the total one.
 *
 * Reads no property of any injected object. A composition step that called
 * `services.features.enabled()` here would put an installation's toggle state into
 * app construction, which is precisely the leak that would make the committed
 * contract document depend on the machine that generated it.
 *
 * The journal's clock is captured lazily: `environment.now` is read when the first
 * refusal is recorded, not here, for the same reason. Nothing in this function
 * calls anything.
 */
export function resolveAppServices(services: AppServices): ResolvedAppServices {
	const environment = services.environment ?? systemEnvironment;
	return {
		vault: services.vault ?? null,
		transport: services.transport ?? NO_TRANSPORTS,
		serves: services.serves ?? 'rest',
		log: services.log ?? NO_LOG,
		auth: services.auth ?? anonymousAuthenticator,
		sessions: services.sessions ?? null,
		changes: services.changes ?? null,
		obsidian: services.obsidian ?? null,
		semantic: services.semantic ?? null,
		dataview: services.dataview ?? null,
		features: services.features ?? NO_FEATURES,
		environment,
		// Per app, not module state: two apps in one process must not share a
		// sequence, or `sequence` would not be an ordering of anything. The journal
		// takes no clock — `append` is handed `nowMs` by the caller — so constructing
		// one here reads nothing and stays inside the "nothing is read at registration
		// time" rule.
		journal: services.journal ?? new ChangeJournal(),
		runtime: services.runtime ?? NO_RUNTIME,
		pluginVersion: services.pluginVersion ?? UNKNOWN_PLUGIN_VERSION,
		// A function reference, not a value read off an injected object: choosing which normal form
		// is composed in is the same act as choosing which transport state is, and it reads nothing.
		pathNormaliser: services.pathNormaliser ?? nfcNormalise,
		// `null` rather than a stand-in, for the reason `vault` is: a search runtime that reported
		// "no cache, no matcher" would answer a plausible-looking empty result instead of naming the
		// missing composition.
		search: services.search ?? null,
		// The host owns its event loop, so yielding is the host's to define. The default is a real
		// macrotask boundary rather than a resolved promise, because a yield that does not actually
		// yield would let a long scan run to its deadline without the deadline ever being observed
		// — the cooperative checks between batches would all land in the same tick.
		yieldToEventLoop: services.yieldToEventLoop ?? yieldByMessage,
	};
}

/**
 * One macrotask boundary, by message rather than by timer: Chromium slows timers to hundreds of
 * milliseconds each while Obsidian is minimized, and a 2,000-note search pauses about 500 times.
 */
function yieldByMessage(): Promise<void> {
	return new Promise((resolve) => {
		const { port1, port2 } = new MessageChannel();
		port1.onmessage = () => {
			port1.close();
			resolve();
		};
		port2.postMessage(null);
	});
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
): (error: Error, context: ErrorHandlerContext) => Response {
	return (error, context) => {
		// **The one place a handler's own failure is visible.** Hono's `compose()` catches a
		// handler's throw one dispatch level below the route's middleware and routes it here, so
		// by the time control returns to that middleware its `await next()` has resolved normally
		// and the rejection is gone. Without this line nothing a route throws is ever journalled,
		// which is why `/v1/audit` was empty: a 404 from a handler produced no entry at all.
		//
		// The reporter is optional and read defensively, because a failure raised *before* any
		// route middleware ran — a body over the limit, say — reaches here with no route behind
		// it. Those are refused upstream and journalled there, so there is nothing to report.
		//
		// Never before the response is built, and never in a way that can change it: a journal
		// that throws must not replace the caller's answer with a 500.
		context.get('reportHandlerFailure')?.(error);
		logFailure(chain, context.req.raw, error);
		return errorResponse(error, { requestId: chain.begin(context.req.raw).requestId });
	};
}

/**
 * What `onError` is handed, and the part of the Hono context this handler actually needs.
 *
 * Narrow rather than `Context<ChainEnv>` so the dependency on the context's `get` is explicit:
 * `onError` receives the framework's context, and a handler that cannot reach the journal would
 * fail silently rather than fail to compile.
 */
export interface ErrorHandlerContext {
	readonly req: { readonly raw: Request };
	readonly get: (key: 'reportHandlerFailure') => ((error: unknown) => void) | undefined;
}

/**
 * The handler for a path no route serves.
 *
 * Registered so a 404 is the same envelope as every other answer. An agent that parses
 * one structure should never meet a bare `text/plain` body, and the recovery hint names
 * where the answer actually is: `GET /v1/capabilities` lists what this build serves, which
 * is the only thing that distinguishes "no such endpoint" from "you have the wrong URL
 * shape for a real one".
 */
export function notFoundHandlerFor(
	chain: CheckChain,
): (context: { readonly req: { readonly raw: Request } }) => Promise<Response> {
	return async (context) => {
		const requestId = chain.begin(context.req.raw).requestId;
		// The method and path are echoed; they are the caller's own request line, not
		// anything from the vault, so there is nothing sensitive to withhold.
		const method = context.req.raw.method;
		const path = new URL(context.req.raw.url).pathname;

		const error = new ApiError('OPERATION_NOT_FOUND', `This build does not serve ${method} ${path}.`, {
			retryable: false,
			recovery: {
				action: 'read_capabilities',
				tool: 'read_capabilities',
				parameters: {},
			},
			details: { method, path },
		});
		logFailure(chain, context.req.raw, error);
		return logRequest(chain, context.req.raw, errorResponse(error, { requestId }), `${method} ${path}`);
	};
}

/**
 * The `defaultHook` signature, named so the app can state it without importing
 * `@hono/zod-openapi`'s internals.
 *
 * `Env` rather than this app's own environment type because the app is deliberately
 * untyped — it must stay assignable to the plain `OpenAPIHono` the contract
 * generator holds. A hook parameter is contravariant, so the *broadest* environment
 * is the one that stays assignable to every narrower instantiation, which is the
 * opposite of the rule a handler follows and is why the two signatures here look
 * inconsistent.
 */
type ValidationHook = NonNullable<OpenAPIHonoOptions<Env>['defaultHook']>;

/**
 * The hook that turns a rejected request into the envelope.
 *
 * Registered as `defaultHook` rather than per route so every future route inherits
 * it: a route that forgot one would answer `INTERNAL_ERROR` about the caller's own
 * malformed query, which is the most confusing possible answer and one nobody would
 * think to look for in the right place.
 *
 * `undefined` on success is the contract of the hook — "I have nothing to add" —
 * and is what lets the validator continue to the handler.
 *
 * Like `errorHandlerFor`, it recovers the request id with `chain.begin` rather than
 * minting one. The chain runs ahead of the validators, so the id already exists and
 * `begin` is idempotent per request: a request that was validated and refused gets
 * the same id as one that succeeded.
 */
export function validationHookFor(chain: CheckChain): ValidationHook {
	return (result, context) => {
		if (result.success) {
			return undefined;
		}
		const error = invalidArgumentFromValidation(result.error);
		// The hook answers instead of throwing, so the error handler never sees this refusal.
		const { reportHandlerFailure } = context.var as Partial<RequestVariables>;
		reportHandlerFailure?.(error);
		logFailure(chain, context.req.raw, error);
		return errorResponse(error, { requestId: chain.begin(context.req.raw).requestId });
	};
}

/**
 * Build the `/v1` app.
 *
 * The check chain is constructed here and attached, and every route is registered
 * with its own copy of it as middleware — see `routes/mount.ts` for why that is
 * per-route rather than `app.use`. Every route is registered **unconditionally**:
 * a feature that is switched off must answer `FEATURE_DISABLED`, never vanish into
 * a 404-shaped absence, and `src/contract/document.ts` requires the document to
 * describe the contract rather than one deployment.
 *
 * ## Unmatched paths answer in this envelope, with their own code
 *
 * A request to a path no route serves used to be answered by Hono's default handler as
 * `text/plain: 404 Not Found`, which breaks the one-envelope rule an agent parses
 * against. It now returns `OPERATION_NOT_FOUND` in the shared envelope, with a recovery
 * hint pointing at `GET /v1/capabilities`.
 *
 * It needed a code of its own rather than reusing `NOTE_NOT_FOUND`. Both answer 404, but
 * they mean opposite things: one says a note is absent, the other says the caller asked
 * the wrong question. Collapsing them would send an agent looking for a file that was
 * never missing. `FEATURE_DISABLED` and `TRANSPORT_DISABLED` are separate for the same
 * reason — same status, different remedy, different actor who has to act.
 */
/**
 * Which surfaces **this build** serves, as the check chain reads it.
 *
 * ## Why this is a function here and not an arrow in `src/main.ts`
 *
 * Because "which transports exist" is a property of the build, and `src/main.ts` had it
 * answering "whatever the REST setting says" for *every* transport id. That made
 * `GET /v1/capabilities` report `mcp` as enabled on a build with no MCP route registered — a
 * discovery document advertising a surface that then answers `OPERATION_NOT_FOUND` for every path.
 *
 * An agent reads `/v1/capabilities` to find out what exists, so a transport reported enabled and
 * then answering "no such endpoint" is the worst available pair of answers. It was caught by
 * running the API, not by a test, which is exactly the gap this closes: the rule is stated once,
 * in the module that owns the transport axes, and can be asserted.
 *
 * The readers are functions rather than booleans so a settings change hot-applies without a
 * reload — `docs/internal/transport.md`'s rule, and the reason `TransportState` is a function at all.
 */
export function servedTransports(isRestEnabled: () => boolean, isMcpEnabled: () => boolean): TransportState {
	return {
		enabled: (transport) => (transport === 'mcp' ? isMcpEnabled() : isRestEnabled()),
	};
}

/**
 * Headers every response carries, whatever produced it.
 *
 * `docs/internal/audit-hono-http.md` HTTP-005: there were none. Every `GET /v1/note` body is vault
 * content, and `docs/internal/security.md` models the token as the entire boundary on loopback —
 * nothing here told any HTTP cache, client library, or the OS to keep a copy of that content
 * out of its store, so a shared machine could end up with note bodies in a disk cache it had
 * no reason to write.
 *
 * `nosniff` is free given every response declares the same media type, and it closes the
 * case where a client would otherwise decide that JSON is HTML.
 *
 * Registered once, rather than set at each of the success, refusal and not-found sites, so a
 * new route cannot ship without them.
 */
function vaultResponseHeaders(c: Context, next: Next): Promise<void> {
	c.header('cache-control', 'no-store');
	c.header('x-content-type-options', 'nosniff');
	return next();
}

export function createApp(services: AppServices): OpenAPIHono {
	const resolved = resolveAppServices(services);
	const chain = createCheckChain(resolved);
	const app = new OpenAPIHono({ defaultHook: validationHookFor(chain) });

	// **The request-body cap is no longer registered here.** It used to be `app.use('*',
	// guardRequestBody)`, ahead of every route and therefore ahead of every check, so a body
	// was read and parsed before transport, authentication, feature and scope ran — and a
	// refusal escaped with no journal entry, because the reporter that records one is only
	// published by the per-route middleware downstream of this line.
	//
	// `middlewareFor` now calls `guardRequestBody` itself, after the chain passes and before
	// the handler. That keeps the one property the cap depends on — it runs ahead of the
	// handler, and so ahead of the declared body `@hono/zod-openapi` would otherwise buffer,
	// which is the reference project's 256 MiB defect — while losing nothing. See
	// `docs/internal/audit-hono-http.md` HTTP-001 and `docs/internal/audit-repository.md`, A12.
	//
	// It also removes the `ALL *` entry this line put in Hono's route table, which check 1 of
	// `task contract:check` compares against the document's operations.
	attachCheckChain(app, chain);
	app.onError(errorHandlerFor(chain));
	app.notFound(notFoundHandlerFor(chain));

	// Registered after the chain and before any route, so it applies to successes, refusals and
	// not-founds alike without each of them having to remember it.
	app.use('*', vaultResponseHeaders);

	app.openAPIRegistry.registerComponent('securitySchemes', BEARER_SCHEME, { type: 'http', scheme: 'bearer' });

	const mount = { app, chain, journal: resolved.journal, environment: resolved.environment };
	registerCapabilities(mount, resolved);
	registerSessions(mount, resolved);
	registerHealth(mount, resolved);
	registerAudit(mount);
	registerNote(mount, resolved);
	registerRevision(mount, resolved);
	registerNoteStructure(mount, resolved);
	registerNoteProperties(mount, resolved);
	registerNoteLinks(mount, resolved);
	registerSearchRoutes(mount, resolved);
	registerSearchStatus(mount, resolved);
	registerContext(mount, resolved);
	registerChanges(mount, resolved);
	registerBrowse(mount, resolved);
	registerSemantic(mount, resolved);
	registerDataview(mount, resolved);

	return app;
}