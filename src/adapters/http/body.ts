/**
 * The request-body rules this API enforces.
 *
 * `docs/internal/security.md` requires two protections that no code implemented until now, because every
 * route until now was a `GET` with query parameters and there was nothing to protect:
 *
 * > - A **strict content type** per route. JSON routes accept `application/json` and reject
 * >   anything else with `UNSUPPORTED_MEDIA_TYPE`.
 * > - **A real body-size cap per route.** The reference project registered a catch-all parser
 * >   that would buffer any unmatched content type up to 256 MiB into memory — a trivial
 * >   memory-exhaustion vector for any authenticated client.
 *
 * ## Why this is middleware, and why it is not Hono's `bodyLimit`
 *
 * Both rules have to run **before** the per-route body validator, because `@hono/zod-openapi`
 * parses and validates the declared request body before the handler does. A rule enforced in a
 * handler arrives after the framework has already acted on the body:
 *
 * - A size cap there bounds nothing, because the memory is already spent. That is the reference
 *   project's 256 MiB defect with a smaller number attached.
 * - A content-type check there would never run: the validator rejects an unparseable body first,
 *   and that rejection escaped as `INTERNAL_ERROR` rather than the documented `415`. This was
 *   verified, not assumed — before the refusal below existed it surfaced as a 500 on every
 *   malformed request. **Past tense on purpose:** `malformedJson` is raised here now, ahead of
 *   any handler, so the document below describes what the file used to do.
 *
 * Hono ships a `bodyLimit` middleware that looks like the answer, and reading its source is why
 * this file exists instead. **It trusts `Content-Length`:**
 *
 * ```js
 * if (headers.has('content-length') && !hasTransferEncoding)
 *   return parseInt(headers.get('content-length')) > maxSize ? onError(c) : next();
 * ```
 *
 * `Content-Length` is caller-supplied. A client that understates it passes the check, and the
 * body is then buffered **by the downstream parser** — that is what buffers, not `bodyLimit`
 * itself, which reads nothing on its fast path and hands the stream straight on. So the limit is
 * bypassable, but the bypass reaches only as far as whoever reads the body next, and *this*
 * middleware has no fast path: it measures the stream with a running total and refuses the moment
 * the total passes the ceiling, so the header changes nothing.
 *
 * `docs/internal/audit-hono-http.md` HTTP-010 recorded this paragraph attributing the buffering to
 * `bodyLimit`. The conclusion was right and the mechanism was not, and a comment whose
 * conclusion is right for the wrong reason is one a future reader will "simplify" back into a
 * bug — which is the failure `AGENTS.md` names.
 *
 * ## How the body survives being read here
 *
 * After measuring, the buffered bytes are put back on `c.req.raw` as a fresh `Request`, so the
 * framework's validator still gets to read the body and `c.req.valid('json')` works normally. This
 * middleware is therefore the **only** reader, and it reads once.
 *
 * ## What this costs
 *
 * A bodiless request — every `GET` in the API — returns immediately without touching the stream, so
 * the read routes pay nothing. A request with a body is buffered once up to the ceiling, which is
 * bounded and small (16 KiB), so the buffering is the point rather than a cost.
 *
 * ## Nothing here imports `obsidian`
 *
 * It is headers and streams, both web standards, so this file bundles and tests with no editor
 * running — the same rule the rest of the adapter follows.
 */

import type { Context, Next } from 'hono';

import { ApiError } from '../../errors.js';
import { MAX_REQUEST_BODY_BYTES } from '../../core/limits.js';

/** The only media type any route in this API accepts. */
export const JSON_MEDIA_TYPE = 'application/json';

/**
 * Refuse a media type this route does not accept.
 *
 * The received type is **not** echoed back. It is caller-supplied and unbounded —
 * `Content-Type: application/json; boundary=` followed by a megabyte of text is a valid header —
 * and `docs/internal/security.md` forbids replaying caller text back into whichever transcript or log the
 * response lands in. The accepted type is stated instead, which is what the caller actually needs.
 */
function unsupportedMediaType(): ApiError {
	return new ApiError('UNSUPPORTED_MEDIA_TYPE', `This operation accepts ${JSON_MEDIA_TYPE} and nothing else.`, {
		retryable: false,
		recovery: {
			action: 'correct_request_parameters',
			parameters: { 'content-type': JSON_MEDIA_TYPE },
		},
		details: { accepted: JSON_MEDIA_TYPE },
	});
}

/**
 * A body over the published ceiling.
 *
 * `FILE_TOO_LARGE`, not `RESULT_LIMIT_EXCEEDED`, because `errors.ts` assigns them differently:
 * `RESULT_LIMIT_EXCEEDED` is the *response* ceiling the caller asked to raise, while this is the
 * *request* arriving over the limit. Same status, different facts, so they stay distinct.
 *
 * The ceiling is stated and no size is echoed: the only trustworthy number here is the one this API
 * published, because any figure derived from the request came from the caller.
 */
function tooLarge(limit: number): ApiError {
	return new ApiError(
		'FILE_TOO_LARGE',
		`The request body is larger than the ${String(limit)}-byte limit this API publishes.`,
		{
			retryable: false,
			recovery: { action: 'reduce_request_budget', parameters: { [limitName(limit)]: limit } },
			details: { [limitName(limit)]: limit },
		},
	);
}

function limitName(limit: number): string {
	return limit === MAX_REQUEST_BODY_BYTES ? 'max_request_body_bytes' : 'max_change_body_bytes';
}

/**
 * A body that is not JSON.
 *
 * The parse error's own message quotes the offending text, and `docs/internal/security.md` forbids putting
 * caller content or a third-party message into a response. A fixed sentence is the whole answer:
 * the caller knows what it sent.
 */
function malformedJson(): ApiError {
	return new ApiError('INVALID_ARGUMENT', 'The request body is not valid JSON.', {
		retryable: false,
		recovery: { action: 'correct_request_parameters', parameters: { 'content-type': JSON_MEDIA_TYPE } },
		details: { reason: 'malformed_json' },
	});
}

/**
 * Whether the request declares the one media type this API accepts.
 *
 * Parameters are tolerated and the comparison is case-insensitive, because `charset=utf-8` and
 * `Content-Type: Application/JSON` are the same request as the bare form, and refusing them would be
 * refusing correct callers over punctuation.
 *
 * Everything else is refused, **including** `application/json-patch+json`. A structured suffix is a
 * different media type, and one close enough to the accepted form to be worth naming explicitly
 * rather than leaving a reader to wonder whether it was considered.
 */
function acceptsJson(contentType: string | null): boolean {
	if (contentType === null) {
		return false;
	}
	// Split on the first `;` so `charset=utf-8` and its relatives are parameters rather than part
	// of the media type, then compare the essence.
	const essence = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
	return essence === JSON_MEDIA_TYPE;
}

/**
 * Enforce the content-type, size, and shape rules on every request that carries a body.
 *
 * **App-level middleware, ahead of every route.** See the file header for why none of this can
 * live in a handler.
 *
 * A request with no body returns immediately. Every `GET` in this API takes that path, so the read
 * routes pay nothing for a rule that only exists for the two `POST` routes.
 *
 * @throws ApiError `UNSUPPORTED_MEDIA_TYPE`, `FILE_TOO_LARGE`, or `INVALID_ARGUMENT`.
 */
export async function guardRequestBody(c: Context, next: Next, limit: number = MAX_REQUEST_BODY_BYTES): Promise<void> {
	const request = c.req.raw;
	if (request.body === null) {
		await next();
		return;
	}

	if (!acceptsJson(request.headers.get('content-type'))) {
		throw unsupportedMediaType();
	}

	const bytes = await readBounded(request, limit);

	// **Decoded once, here, and fatally.** `docs/internal/audit-hono-http.md` HTTP-007: this used to
	// decode each chunk into a string and re-encode on the way out, which made three things
	// true that should not have been —
	//
	//   * the cap was on *wire* bytes while the validator saw more, because invalid UTF-8
	//     becomes U+FFFD at three bytes each (bounded at 3× the ceiling, so not exploitable,
	//     but the published number was not the enforced one);
	//   * the caller's stale `content-length` was carried onto a differently-sized body;
	//   * a body that is not valid UTF-8 was **accepted** — `JSON.parse` succeeds on a string
	//     carrying replacement characters inside a literal, so a caller got `200` for bytes
	//     this API never claimed to understand.
	//
	// `fatal: true` is what turns the third into a refusal, and it costs one decode because
	// the bytes are handed on rather than a string rebuilt from them.
	//
	// Checked here rather than left to the framework, because the framework's own rejection of
	// an unparseable body escapes as `INTERNAL_ERROR` — telling the caller that its own
	// malformed request was a server fault.
	try {
		JSON.parse(UTF8_FATAL.decode(bytes));
	} catch {
		throw malformedJson();
	}

	// Put the bytes back so the per-route validator can read the body. Without this the stream
	// is already consumed and the framework meets a locked reader — which is exactly the
	// `ReadableStream is locked` failure that sent the first draft of this file looking elsewhere.
	//
	// `content-length` is dropped rather than copied: it described the body as it arrived, and
	// the body handed on is the same bytes, so copying it forward is only right by accident —
	// a stale or absent header is better than one that is confidently wrong.
	const headers = new Headers(request.headers);
	headers.delete('content-length');
	c.req.raw = new Request(request, { body: bytes, headers, duplex: 'half' } as RequestInit);
	await next();
}

/**
 * Decoding that refuses what it cannot represent.
 *
 * Non-fatal decoding substitutes U+FFFD and says nothing, which is what made an invalid-UTF-8
 * body a `200`. A JSON API has no way to answer a request whose bytes it cannot read.
 */
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });

/**
 * Read the whole stream as **bytes**, refusing the moment it passes `limit`.
 *
 * **Measured, never trusted.** There is deliberately no `Content-Length` fast path: that header is
 * caller-supplied, and a fast path that consults it is a limit anyone can understate past. The
 * running total is the control, and it is what makes `max_request_body_bytes` mean what it says.
 *
 * The stream is cancelled on refusal rather than drained — draining a body the caller has already
 * lost interest in spends the editor's event loop on bytes nobody will read.
 */
async function readBounded(request: Request, limit: number): Promise<Uint8Array> {
	const reader = request.body?.getReader();
	if (reader === undefined) {
		return new Uint8Array(0);
	}

	// Bytes, not strings: decoding here would make the cap describe wire bytes while the
	// validator received a different size, and would silently accept invalid UTF-8. See
	// HTTP-007 at the call site.
	const chunks: Uint8Array[] = [];
	let received = 0;

	for (;;) {
		const { done, value } = await reader.read();
		if (done) {
			break;
		}
		received += value.byteLength;
		if (received > limit) {
			await reader.cancel().catch(() => undefined);
			throw tooLarge(limit);
		}
		chunks.push(value);
	}

	const bytes = new Uint8Array(received);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return bytes;
}