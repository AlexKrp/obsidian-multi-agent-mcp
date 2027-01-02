/**
 * The HTTP status for every stable error code, and the one place a core failure
 * becomes an HTTP response.
 *
 * ## Why the mapping lives in the adapter
 *
 * `ERROR_CODES` in `src/types.ts` is transport vocabulary: it is what the
 * contract publishes and what both adapters must produce **identically**
 * (docs/internal/testing.md, "Every behaviour must be equivalent through HTTP and MCP").
 * A status number is not part of that vocabulary — it is an HTTP fact, and MCP
 * has none. So the codes live in core, the statuses live here, and this file is
 * the whole of the translation.
 *
 * An adapter that invented its own status for a code would let HTTP and MCP
 * disagree about how bad something is, which is exactly the divergence
 * docs/internal/architecture.md forbids.
 *
 * ## The status table
 *
 * | Code | Status | Why that status |
 * | --- | --- | --- |
 * | `AUTH_REQUIRED` | 401 | The request carried no usable credential. `WWW-Authenticate` is sent with it. |
 * | `PERMISSION_DENIED` | 403 | The caller is identified and the scopes are wrong. A wider credential fixes it; a retry does not. |
 * | `TRANSPORT_DISABLED` | 503 | docs/internal/transport.md fixes this at 503: the listener is off, and it may be on again in a moment. Not 404 — the route exists. |
 * | `FEATURE_DISABLED` | 503 | Same shape as a disabled transport and the same remedy in a different actor's hands: the user flips a toggle. Sharing 503 with `TRANSPORT_DISABLED` is safe because the body carries the code and the `recovery.action` differs (`enable_feature` vs `enable_transport`). |
 * | `FILE_LOCKED` | 409 | **Not 423.** 423 Locked is a WebDAV extension that generic HTTP clients mishandle, and the remedy here is re-read-and-retry — identical to a revision conflict, which is 409. A held advisory lock and a changed file are both "the world moved, look again". |
 * | `NOTE_NOT_FOUND` | 404 | A named note does not exist. |
 * | `OPERATION_NOT_FOUND` | 404 | The request named an endpoint this build does not serve. Also 404, and kept separate: reusing `NOTE_NOT_FOUND` would send an agent hunting for a missing file when it asked the wrong question. The remedy differs, so the codes differ. |
 * | `INVALID_PATH` | 400 | The caller's path failed the policy in `src/core/vault/paths.ts`. |
 * | `INVALID_ARGUMENT` | 400 | The request body or query failed schema validation. |
 * | `REVISION_CONFLICT` | 409 | The caller's expected revision is stale: current state conflicts with the request. |
 * | `PLAN_EXPIRED` | 409 | The plan no longer describes the vault. Re-planning is a conflict with current state, not a `410 Gone` — the note it referred to is usually still there. |
 * | `WRITE_CONFLICT` | 409 | A concurrent write won. Retry with a fresh read. |
 * | `JOURNAL_UNAVAILABLE` | 503 | Changes cannot be recorded. Like a disabled feature, it works again once the user acts. |
 * | `RATE_LIMITED` | 429 | docs/internal/concurrency.md fixes this at 429 with `retry_after`. |
 * | `RESULT_LIMIT_EXCEEDED` | 413 | The **request** asked for more than a published ceiling (`max_response_bytes`, `max_results`), so the entity the caller sent is too large. Not 507 and not 400: the ceiling is published in `GET /v1/capabilities`, and exceeding a published ceiling is a size problem. |
 * | `INTEGRATION_UNAVAILABLE` | 503 | A required third-party plugin is not installed. AGENTS.md rule 8 forbids a generic 500 here; 503 says "install it and it works". |
 * | `COMMAND_NOT_ALLOWED` | 403 | The command is not on the allowlist. An authorization refusal with its own code and its own remedy, per docs/internal/api-contract.md. |
 * | `TEMPLATE_NOT_ALLOWED` | 403 | As above, for a template. |
 * | `EXTENSION_NOT_INSTALLED` | 501 | Not-unavailable-**now**, not-implemented-**here**. An extension is a capability this build does not offer at all, on any installation, whatever the user does. 503 would promise it could start working after a wait. |
 * | `FILE_TOO_LARGE` | 413 | As `RESULT_LIMIT_EXCEEDED`: the request's payload exceeds a ceiling the contract publishes. |
 * | `UNSUPPORTED_MEDIA_TYPE` | 415 | The one status RFC 9110 defines for this exact condition. |
 * | `INTERNAL_ERROR` | 500 | A fault on this side, with no action the caller can take beyond retrying. |
 *
 * ## Exhaustiveness is a compile error, and a miss is a loud throw
 *
 * The table is declared as `Record<ErrorCode, number>`, so adding a code to
 * `ERROR_CODES` without adding a status here **fails `task typecheck`** — the
 * omission cannot reach a run. That is why this is a table and not a `switch`:
 * a `switch` with no `default` proves nothing at compile time and a `switch` with
 * a `default` swallows the next code silently.
 *
 * The runtime half is the second line of defence, because the type can be
 * defeated from the outside: a code assembled by a cast, or by a plugin building
 * an `ApiError` with a string it invented. `statusForCode` therefore **throws**
 * on a code it does not carry. `default: return 500` is precisely the silent
 * failure this repository forbids — it would report "server fault" for a contract
 * mistake and make the mistake invisible until somebody read a log.
 *
 * The throw is deliberately **not** caught by `errorResponse`. Catching it there
 * would convert a repository defect into a plausible-looking 500, which is the
 * same invisibility with an extra step: a defect that answers 500 is a defect
 * nobody finds, while one that fails every request with the missing mapping named
 * is found the first time it is hit.
 *
 * ## What crosses the boundary
 *
 * `failure()` in `src/core/envelope.ts` does the serialising and nothing here
 * bypasses it. Four things are worth stating because they are the whole of
 * docs/internal/security.md's "Error hygiene":
 *
 * 1. **A non-`ApiError` is replaced wholesale.** An Obsidian exception, a
 *    Templater rejection, or a `TypeError` from the framework arrives as a plain
 *    `Error` whose `message` names an absolute path and a third party. It never
 *    reaches the body: the adapter replaces it with one fixed `INTERNAL_ERROR`
 *    message. That single substitution is what makes "no raw third-party error
 *    messages" a structural property rather than a promise — there is no code
 *    path that copies `error.message` from anything we do not raise ourselves.
 * 2. **No stack.** `ErrorBody` has four fields and none of them is one.
 * 3. **`details` never crosses.** `ErrorBody` declares no `details`, so a host
 *    path put in `details` cannot leak — and, for the same reason, a
 *    `retry_after_ms` recorded only in `details` cannot reach the body either.
 *    That is why the retry hint also travels as a header.
 * 4. **No credential.** Nothing here reads a token, and the one place that does
 *    (`bearerTokenOf` in `middleware.ts`) hands it to an authenticator and
 *    nothing else.
 *
 * ## Nothing here reads a clock, a random source, or the vault
 *
 * `api/openapi.json` must stay byte-identical across runs, and the error path
 * runs inside the app that generates it. `errorResponse` is therefore a pure
 * function of its three arguments, which is also what lets this file be tested
 * without a server.
 */

import { failure, type RequestContext } from '../../core/envelope.js';
import type { ErrorCode } from '../../types.js';
import { isApiError, ApiError } from '../../errors.js';

/* ------------------------------------------------------------------------- *
 * The status table
 * ------------------------------------------------------------------------- */

/**
 * Every stable error code, and the one HTTP status it maps to.
 *
 * `Record<ErrorCode, number>` rather than a partial map or a `switch`: the
 * completeness of this object is checked by the compiler, and a missing entry is
 * a build failure rather than a runtime surprise. See the module header for why
 * the table and not a `switch`.
 */
export const HTTP_STATUS_BY_CODE: Readonly<Record<ErrorCode, number>> = Object.freeze({
	AUTH_REQUIRED: 401,
	PERMISSION_DENIED: 403,
	TRANSPORT_DISABLED: 503,
	FEATURE_DISABLED: 503,
	// 409, not 423: the remedy is re-read and retry, the same as a conflict.
	FILE_LOCKED: 409,
	NOTE_NOT_FOUND: 404,
	// 404 as well, and deliberately distinct from NOTE_NOT_FOUND: this names an
	// endpoint this build does not serve, which sends an agent to capabilities rather
	// than to a missing file. See the vocabulary note in docs/internal/api-contract.md.
	OPERATION_NOT_FOUND: 404,
	INVALID_PATH: 400,
	INVALID_ARGUMENT: 400,
	REVISION_CONFLICT: 409,
	PLAN_EXPIRED: 409,
	WRITE_CONFLICT: 409,
	JOURNAL_UNAVAILABLE: 503,
	RATE_LIMITED: 429,
	// 413: the request exceeds a ceiling the contract publishes.
	RESULT_LIMIT_EXCEEDED: 413,
	INTEGRATION_UNAVAILABLE: 503,
	COMMAND_NOT_ALLOWED: 403,
	TEMPLATE_NOT_ALLOWED: 403,
	// 501, not 503: no installation and no wait will make this exist.
	EXTENSION_NOT_INSTALLED: 501,
	FILE_TOO_LARGE: 413,
	UNSUPPORTED_MEDIA_TYPE: 415,
	INTERNAL_ERROR: 500,
});

/**
 * A code with no status in the table.
 *
 * A distinct class rather than a bare `Error` so a caller — and a test — can
 * tell "this repository is missing a mapping" from "something failed at runtime".
 * It is not an `ApiError`: it is never an agent-facing condition, and wrapping it
 * as one would give it an HTTP status, which is the very thing that is missing.
 */
export class UnmappedErrorCodeError extends Error {
	/** The code that was asked about, whatever its provenance. */
	readonly code: string;

	constructor(code: string) {
		super(
			`no HTTP status is mapped for error code ${JSON.stringify(code)}: add it to ` +
				'HTTP_STATUS_BY_CODE in src/adapters/http/errors.ts and to the "Stable error codes" ' +
				'list in docs/internal/api-contract.md in the same change',
		);
		this.name = 'UnmappedErrorCodeError';
		this.code = code;
	}
}

/**
 * The HTTP status for one error code.
 *
 * @throws UnmappedErrorCodeError for any code the table does not carry. The
 * throw is the point: see the module header.
 */
export function statusForCode(code: ErrorCode): number {
	const status = HTTP_STATUS_BY_CODE[code];
	if (status === undefined) {
		throw new UnmappedErrorCodeError(String(code));
	}
	return status;
}

/* ------------------------------------------------------------------------- *
 * Retry hints
 * ------------------------------------------------------------------------- */

/**
 * The header that carries `retry_after_ms` verbatim.
 *
 * A millisecond-valued header rather than the standard `Retry-After`, which is
 * whole seconds: the limiter's answers are token-bucket arithmetic and are
 * routinely not round numbers, and rounding them here would hand an agent a
 * promise this build cannot keep. The body's `error.recovery.parameters` carries
 * the same number for a caller that reads the envelope instead of the headers.
 */
export const RETRY_AFTER_MS_HEADER = 'retry-after-ms';

/**
 * The wait an error asks for, in milliseconds, or `null` when it asks for none.
 *
 * Read from the recovery hint first and from `details` second. Both are
 * legitimate homes for it and the limiter uses both, but they are not
 * interchangeable: `recovery` is what crosses the boundary, `details` is
 * developer-facing and is dropped by the envelope. A value that is not a
 * non-negative finite number is treated as absent rather than clamped, because a
 * nonsense wait is a bug in the raiser and passing it on would make the bug
 * reachable from a client.
 */
export function retryAfterMsOf(error: ApiError): number | null {
	const candidates = [
		(error.recovery?.parameters ?? {})['retry_after_ms'],
		(error.details ?? {})['retry_after_ms'],
	];

	for (const candidate of candidates) {
		if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0) {
			return Math.ceil(candidate);
		}
	}

	return null;
}

/* ------------------------------------------------------------------------- *
 * The response
 * ------------------------------------------------------------------------- */

/**
 * The message used for every failure this API did not raise itself.
 *
 * One constant, and never the thrown message. See the module header: this is
 * the substitution that keeps a host path and a third-party plugin's wording out
 * of every response.
 */
const UNATTRIBUTED_FAILURE_MESSAGE = 'The request could not be completed. No internal detail is reported.';

/**
 * Reduce anything thrown to the one error type that may cross the boundary.
 *
 * An `ApiError` passes through untouched, so a typed refusal from a deeper layer
 * keeps its code, its recovery hint, and its retryability. Everything else
 * becomes one fixed `INTERNAL_ERROR`, `retryable: true` — an unattributable fault
 * is precisely the case that may succeed unchanged on a retry, and it is already
 * `retryable` by default in `src/types.ts`.
 *
 * Exported because a second substitution elsewhere would be a second place a
 * third-party message could be replaced by something harmless — or, worse, not
 * replaced. `middlewareFor` needs the reduced error to record it in the audit
 * journal, and it must be the *same* reduction `errorResponse` performs, or a
 * journal entry could name a code the client never received. The function is
 * idempotent, so `errorResponse(reduceToApiError(e))` is the same answer as
 * `errorResponse(e)`.
 */
export function reduceToApiError(error: unknown): ApiError {
	if (isApiError(error)) {
		return error;
	}
	return new ApiError('INTERNAL_ERROR', UNATTRIBUTED_FAILURE_MESSAGE, { retryable: true });
}

/** The JSON media type every response in this API carries. */
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';

/**
 * A request-validation failure, as a shape rather than a `ZodError`.
 *
 * Structural on purpose: `errors.ts` otherwise imports nothing but core, and the
 * two members it needs are the only ones any validator's error carries. Declaring
 * the shape here means swapping `zod` for another validator is a change to the call
 * site and not to the error boundary.
 */
export interface ValidationFailure {
	readonly issues: readonly {
		readonly path: readonly PropertyKey[];
		readonly message: string;
		/** The fields nobody asked for, when that is what is wrong. */
		readonly keys?: readonly string[];
	}[];
}

/** Field names are the caller's own text, so neither their number nor their length is trusted. */
const MAX_FIELDS = 10;
const MAX_FIELD_CHARS = 80;

/**
 * The one `INVALID_ARGUMENT` every rejected request gets.
 *
 * ## Only the field names, never the messages
 *
 * A validator's message can quote the value it rejected, and echoing an
 * unbounded caller-supplied string back into a response is the shape of problem
 * docs/internal/security.md's error hygiene exists to prevent. The field paths are enough
 * for an agent to fix its request, and the constraint it broke is published in
 * `api/openapi.json` — which is the contract, and the reason an agent imported it
 * in the first place.
 *
 * Deduplicated, because one missing required field in a nested object produces one
 * issue per parent and a refusal naming `data, data, data` reads as a defect in the
 * API rather than as one thing an agent has to fix.
 *
 * ## Why 400 and not 500
 *
 * Without a hook, `zValidator` rethrows a `ZodError`, `app.onError` reduces it, and
 * the client is told `INTERNAL_ERROR` about its own malformed request. That sends
 * whoever is debugging to the server for a problem only the caller has, and it is
 * the exact confusion `INVALID_ARGUMENT` exists to prevent. See
 * `validationHookFor` in `app.ts`, which is where the hook is registered.
 */
export function invalidArgumentFromValidation(failure: ValidationFailure): ApiError {
	const named = (each: (issue: ValidationFailure['issues'][number]) => readonly (readonly PropertyKey[])[]): readonly string[] =>
		[...new Set(failure.issues.flatMap(each).map((path) => (path.length === 0 ? '(request)' : path.map(String).join('.').slice(0, MAX_FIELD_CHARS))))].slice(0, MAX_FIELDS);
	const unknown = named(({ path, keys }) => (keys ?? []).map((key) => [...path, key]));
	const wrong = named(({ path, keys }) => (keys === undefined ? [path] : []));
	const fields = [...unknown, ...wrong].slice(0, MAX_FIELDS);
	const message = [
		...(unknown.length === 0 ? [] : [`Not a field of this request: ${unknown.join(', ')}.`]),
		...(wrong.length === 0 ? [] : [`The request does not satisfy the schema. Check: ${wrong.join(', ')}.`]),
	].join(' ');
	return new ApiError('INVALID_ARGUMENT', message, {
		retryable: false,
		recovery: {
			action: 'correct_request_parameters',
			parameters: { fields },
		},
		details: { fields },
	});
}

/** The challenge a 401 sends, so a client is told where to put the credential. */
const BEARER_CHALLENGE = 'Bearer realm="multi-agent-mcp"';

const UNAUTHORIZED = 401;

/**
 * Serialise a core failure as an HTTP response.
 *
 * The only function in this file that builds a `Response`, and the only one the
 * adapter needs: a route that catches an error, the middleware chain that
 * refuses a request, and `app.onError` all call this, so there is exactly one
 * status for each code and exactly one place a leak could enter.
 *
 * The `context` supplies `meta.request_id`, so a failure is correlatable with the
 * rest of the request even when the failure happened before anything else had
 * run.
 */
export function errorResponse(error: unknown, context: RequestContext): Response {
	const api = reduceToApiError(error);
	const status = statusForCode(api.code);

	// `failure()` owns the serialisation. Nothing below re-reads `api.message`,
	// `api.details`, or `api.stack`, which is what keeps the leak list in the
	// module header true by construction rather than by review.
	const body = failure(api, context);

	// `vaultResponseHeaders` in `app.ts` sets these through the context, which a hand-built
	// `Response` here discards — so a refusal would ship without them. Same two headers, for
	// the same reason (`docs/internal/audit-hono-http.md` HTTP-005): an error body can carry vault
	// content in its `path`, and nothing should be allowed to keep a copy.
	const headers = new Headers({
		'content-type': JSON_CONTENT_TYPE,
		'cache-control': 'no-store',
		'x-content-type-options': 'nosniff',
	});
	const retryAfterMs = retryAfterMsOf(api);
	if (retryAfterMs !== null) {
		headers.set(RETRY_AFTER_MS_HEADER, String(retryAfterMs));
	}
	if (status === UNAUTHORIZED) {
		headers.set('www-authenticate', BEARER_CHALLENGE);
	}

	return new Response(JSON.stringify(body), { status, headers });
}
