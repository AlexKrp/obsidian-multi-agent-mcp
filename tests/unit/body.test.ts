/**
 * The request-body guard.
 *
 * `docs/internal/audit-hono-http.md` HTTP-008 recorded that the one file bounding every
 * request body had no direct test, and `docs/internal/audit-repository.md` A12 moved the
 * guard from `app.use('*', …)` into `middlewareFor`. That move is the riskiest of
 * the audit fixes: the cap is only worth anything while it runs **before** the
 * body is buffered, and getting that wrong reopens the reference project's
 * 256 MiB defect. So the cap itself is asserted here at the published limit,
 * rather than inferred from the contract tests that happen to route through it.
 *
 * These are unit tests of one exported function, driven through Hono so the real
 * `Request`/`Context` pair is exercised — a hand-built fake context would test
 * the fake.
 */

import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { guardRequestBody, JSON_MEDIA_TYPE } from '../../src/adapters/http/body.js';
import { MAX_REQUEST_BODY_BYTES } from '../../src/core/limits.js';
import { ApiError } from '../../src/errors.js';

/**
 * Runs `guardRequestBody` over one request and reports what it decided.
 *
 * `code` is the `ApiError` code the guard **threw**, captured with Hono's own
 * `onError` rather than by reaching into the guard's return value — a `try`/`catch`
 * around the middleware would test the harness's call shape, not the dispatch.
 * `body` is what the downstream handler could still read, which is the property a
 * guard that consumed the stream without replacing it would fail.
 */
async function guard(
	request: Request,
): Promise<{ code: string | null; body: string; contentLength: string | null }> {
	const app = new Hono();
	app.onError((error, c) => c.json({ code: error instanceof ApiError ? error.code : null }, 400));
	app.use('*', guardRequestBody);
	// Reports what the **downstream** request carries, which is the only place a header the
	// guard rewrote is observable.
	let contentLength: string | null = null;
	app.all('*', async (c) => {
		contentLength = c.req.raw.headers.get('content-length');
		return c.text(await c.req.text());
	});

	const response = await app.fetch(request);
	const text = await response.text();
	let code: string | null;
	try {
		code = (JSON.parse(text) as { code?: string }).code ?? null;
	} catch {
		code = null;
	}
	return { code, body: text, contentLength };
}

function post(body: string | Uint8Array, headers: Record<string, string> = {}): Request {
	return new Request('http://127.0.0.1/v1/search/text', {
		method: 'POST',
		headers: { 'content-type': JSON_MEDIA_TYPE, ...headers },
		body: body as BodyInit,
	});
}

describe('the request-body guard', () => {
	it('passes a well-formed JSON body through, readable by the handler', async () => {
		const outcome = await guard(post('{"query":"roadmap"}'));

		// The guard replaces the consumed stream, so this asserts the round-trip rather than
		// merely the absence of a refusal: a body the handler cannot read is the
		// `ReadableStream is locked` failure the module documents.
		expect(outcome.code).toBeNull();
		expect(outcome.body).toBe('{"query":"roadmap"}');
	});

	it('refuses a media type that is not JSON', async () => {
		const request = new Request('http://127.0.0.1/v1/search/text', {
			method: 'POST',
			headers: { 'content-type': 'text/plain' },
			body: 'x',
		});

		expect((await guard(request)).code).toBe('UNSUPPORTED_MEDIA_TYPE');
	});

	it('refuses a structured JSON suffix, which is a different media type', async () => {
		const request = new Request('http://127.0.0.1/v1/search/text', {
			method: 'POST',
			headers: { 'content-type': 'application/json-patch+json' },
			body: '[]',
		});

		expect((await guard(request)).code).toBe('UNSUPPORTED_MEDIA_TYPE');
	});

	it('accepts parameters and mixed case on the accepted type', async () => {
		const request = new Request('http://127.0.0.1/v1/search/text', {
			method: 'POST',
			headers: { 'content-type': 'Application/JSON; charset=utf-8' },
			body: '{"query":"a"}',
		});

		expect((await guard(request)).code).toBeNull();
	});

	it('refuses a malformed body as the caller\'s fault, not a server fault', async () => {
		// A bare `JSON.parse` failure escaping the framework arrives as INTERNAL_ERROR, which
		// tells the caller its own bad request was our bug.
		expect((await guard(post('{not json'))).code).toBe('INVALID_ARGUMENT');
	});

	it('lets a body with no body through untouched, so every GET pays nothing', async () => {
		const app = new Hono();
		app.use('*', guardRequestBody);
		app.get('*', (c) => c.text('read'));

		const response = await app.fetch(new Request('http://127.0.0.1/v1/note'));
		expect(await response.text()).toBe('read');
	});

	it('refuses a body over the published ceiling', async () => {
		const oversized = JSON.stringify({ q: 'x'.repeat(MAX_REQUEST_BODY_BYTES) });

		expect((await guard(post(oversized))).code).toBe('FILE_TOO_LARGE');
	});

	it('accepts a body exactly at the ceiling', async () => {
		// The boundary is what makes the limit a number rather than a threshold: if the
		// comparison were `>=` rather than `>`, this is the assertion that fails. Padded
		// inside a JSON string, because a body of bare `x` is not JSON and would trip the
		// malformed-body rule before the size rule was ever reached.
		const prefix = '{"q":"';
		const suffix = '"}';
		const padded = prefix + 'x'.repeat(MAX_REQUEST_BODY_BYTES - prefix.length - suffix.length) + suffix;
		expect(padded).toHaveLength(MAX_REQUEST_BODY_BYTES);

		expect((await guard(post(padded))).code).toBeNull();
	});

	it('ignores a Content-Length that understates the body', async () => {
		// The header is caller-supplied. A fast path that trusted it would let the real body
		// through at any size, which is the whole reason the stream is measured instead.
		const body = JSON.stringify({ q: 'x'.repeat(MAX_REQUEST_BODY_BYTES + 1_024) });
		const request = new Request('http://127.0.0.1/v1/search/text', {
			method: 'POST',
			headers: { 'content-type': JSON_MEDIA_TYPE, 'content-length': '2' },
			body,
		});

		expect((await guard(request)).code).toBe('FILE_TOO_LARGE');
	});

	it('refuses a body that is not valid UTF-8, rather than answering 200 for it', async () => {
		// `docs/internal/audit-hono-http.md` HTTP-007, and the sharpest of its three consequences.
		// Non-fatal decoding substitutes U+FFFD without saying so, and `JSON.parse` succeeds
		// on a string carrying replacement characters *inside a literal* — so a body of
		// invalid bytes was accepted and answered with a note the caller never sent.
		const outcome = await guard(
			post(new Uint8Array([0x7b, 0xff, 0xfe, 0x22, 0x71, 0x22, 0x7d])),
		);

		expect(outcome.code).toBe('INVALID_ARGUMENT');
	});

	it('hands the validator the same number of bytes the cap measured', async () => {
		// The cap is on wire bytes. When the guard decoded and re-encoded, invalid sequences
		// became three-byte U+FFFD each, so the validator received more than was admitted —
		// bounded at 3x the ceiling, so not exploitable, but the published number was not the
		// enforced one.
		const bytes = new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]);
		const outcome = await guard(post(bytes));

		// Refused rather than grown, which is the whole point: the body cannot reach the
		// validator at a size the cap did not admit.
		expect(outcome.code).toBe('INVALID_ARGUMENT');
	});

	it('does not carry a stale content-length onto the body it hands on', async () => {
		// The header described the body as it arrived. `new Request(request, …)` copied the
		// original headers, so a header that was already wrong stayed wrong on a body of a
		// different size — and the only place that is observable is downstream.
		const outcome = await guard(
			post(JSON.stringify({ query: 'roadmap' }), { 'content-length': '2' }),
		);

		expect(outcome.code).toBeNull();
		expect(outcome.contentLength).toBeNull();
	});

	it('keeps the headers it does not rewrite', async () => {
		const outcome = await guard(post('{"query":"a"}', { 'x-client-id': 'agent-7' }));

		expect(outcome.code).toBeNull();
		expect(outcome.body).toBe('{"query":"a"}');
	});

	it('round-trips a multi-byte character split across chunks', async () => {
		// `readBounded` decodes with `stream: true` per chunk and flushes at the end. Without
		// the flush a body ending mid-character decodes to U+FFFD, which is silent corruption.
		// Valid JSON, so this asserts the decode and not the malformed-body rule.
		const text = JSON.stringify({ q: 'あ'.repeat(400) });
		const bytes = new TextEncoder().encode(text);
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				// Seven bytes: deliberately not a multiple of the three-byte character.
				for (let offset = 0; offset < bytes.length; offset += 7) {
					controller.enqueue(bytes.slice(offset, offset + 7));
				}
				controller.close();
			},
		});
		const request = new Request('http://127.0.0.1/v1/search/text', {
			method: 'POST',
			headers: { 'content-type': JSON_MEDIA_TYPE },
			body: stream,
			// @ts-expect-error -- Node's fetch requires this for a stream body; the real app
			// path constructs the same Request Obsidian's runtime does.
			duplex: 'half',
		});

		const outcome = await guard(request);
		expect(outcome.code).toBeNull();
		expect(outcome.body).toBe(text);
	});
});