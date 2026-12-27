/**
 * The error boundary: one status per code, a loud failure for a missing mapping,
 * and nothing internal leaving the process.
 *
 * ## What is being pinned
 *
 * Priority 1 of this repository is durable contracts, and a status number is part
 * of the contract an agent writes against: a client that retries on 429 and gives
 * up on 409 has to know which is which. So the mapping is asserted per code, not
 * as a count — a test that asserted "all twenty map to a number" would pass with
 * six of them collapsed onto one status.
 *
 * docs/internal/security.md, "Error hygiene" is the other half. The claims below are
 * structural rather than aspirational: a non-`ApiError` is replaced wholesale, so
 * there is no code path that copies `error.message` from anything this project did
 * not raise itself. The tests assert the absence of a host path, a third party's
 * wording, and a stack in the serialised body — the three leaks the reference
 * project shipped.
 */

import { describe, expect, it } from 'vitest';

import {
	errorResponse,
	HTTP_STATUS_BY_CODE,
	RETRY_AFTER_MS_HEADER,
	retryAfterMsOf,
	statusForCode,
	UnmappedErrorCodeError,
} from '../../src/adapters/http/errors.js';
import { API_VERSION, ApiError, ERROR_CODES, type ErrorCode } from '../../src/types.js';

/** A `RequestContext` with a fixed id, so an assertion never depends on a clock. */
const CONTEXT = { requestId: 'req_test' };

/** The parsed body of a response, as the agent would see it. */
async function bodyOf(response: Response): Promise<Record<string, unknown>> {
	return (await response.json()) as Record<string, unknown>;
}

describe('the status table', () => {
	it('covers every code in ERROR_CODES, and nothing else', () => {
		// The two directions matter. A mapping for a code that was retired is a
		// second place that has to be updated when a code is removed, and a code with
		// no mapping is a request that will answer 500 for a contract mistake.
		expect(Object.keys(HTTP_STATUS_BY_CODE).sort()).toEqual([...ERROR_CODES].sort());
	});

	it('maps each code to a status on the 4xx/5xx line, so no code answers 2xx or 3xx', () => {
		for (const code of ERROR_CODES) {
			const status = statusForCode(code);
			expect(status).toBeGreaterThanOrEqual(400);
			expect(status).toBeLessThan(600);
		}
	});

	it('sends the codes a client must distinguish to the statuses a client knows', () => {
		// docs/internal/credentials.md, "Check order": transport 503, auth 401, scope 403.
		expect(statusForCode('TRANSPORT_DISABLED')).toBe(503);
		expect(statusForCode('AUTH_REQUIRED')).toBe(401);
		expect(statusForCode('PERMISSION_DENIED')).toBe(403);

		// 404 is reserved for genuine nonexistence. A disabled feature, a disabled
		// transport, and a missing extension all exist as facts and each names a
		// remedy, so none of them is a 404.
		expect(statusForCode('NOTE_NOT_FOUND')).toBe(404);
		expect(statusForCode('FEATURE_DISABLED')).toBe(503);
		expect(statusForCode('EXTENSION_NOT_INSTALLED')).toBe(501);
		expect(statusForCode('INTEGRATION_UNAVAILABLE')).toBe(503);
	});

	it('reports a held lock as a conflict, not as 423', () => {
		// 423 Locked is a WebDAV extension that generic HTTP clients mishandle, and
		// the remedy here is identical to a revision conflict: re-read and retry.
		expect(statusForCode('FILE_LOCKED')).toBe(409);
		expect(statusForCode('FILE_LOCKED')).not.toBe(423);
	});

	it('reports a request that exceeds a published ceiling as 413', () => {
		// The request is what is too large — the caller asked for more bytes or more
		// items than `GET /v1/capabilities` promises it may.
		expect(statusForCode('RESULT_LIMIT_EXCEEDED')).toBe(413);
		expect(statusForCode('FILE_TOO_LARGE')).toBe(413);
	});

	it('reports the codes whose remedy is to try again as retryable conflicts', () => {
		expect(statusForCode('REVISION_CONFLICT')).toBe(409);
		expect(statusForCode('PLAN_EXPIRED')).toBe(409);
		expect(statusForCode('WRITE_CONFLICT')).toBe(409);
		expect(statusForCode('RATE_LIMITED')).toBe(429);
		expect(statusForCode('UNSUPPORTED_MEDIA_TYPE')).toBe(415);
		expect(statusForCode('INVALID_PATH')).toBe(400);
		expect(statusForCode('INVALID_ARGUMENT')).toBe(400);
		expect(statusForCode('INTERNAL_ERROR')).toBe(500);
	});
});

describe('an unmapped code', () => {
	// Only a value from outside the type can reach this, and that is the point: the
	// table is exhaustive at compile time, so the runtime check defends against a
	// cast, or a plugin that built an `ApiError` from a string it invented.
	const invented = 'TEMPORARILY_UNAVAILABLE' as ErrorCode;

	it('throws rather than answering 500', () => {
		// `default: return 500` is the silent failure this repository forbids: it
		// reports "server fault" for what is a contract mistake and hides the mistake
		// until somebody reads a log nobody is watching.
		expect(() => statusForCode(invented)).toThrow(UnmappedErrorCodeError);
	});

	it('names the code and the fix', () => {
		expect(() => statusForCode(invented)).toThrow(/TEMPORARILY_UNAVAILABLE/);
		expect(() => statusForCode(invented)).toThrow(/HTTP_STATUS_BY_CODE/);
		expect(() => statusForCode(invented)).toThrow(/docs\/internal\/api-contract\.md/);
	});

	it('carries the code as data, so a caller can act without parsing the message', () => {
		try {
			statusForCode(invented);
			expect.unreachable('expected an UnmappedErrorCodeError');
		} catch (error: unknown) {
			expect(error).toBeInstanceOf(UnmappedErrorCodeError);
			expect((error as UnmappedErrorCodeError).code).toBe('TEMPORARILY_UNAVAILABLE');
		}
	});

	it('propagates out of the response builder instead of inventing one', () => {
		// Deliberate, and the reason is worth stating: catching this here would turn
		// a repository defect into a plausible-looking 500. A defect that answers 500
		// is a defect nobody finds; a defect that fails every request loudly, with the
		// missing mapping named, is found the first time it is hit.
		expect(() => errorResponse(new ApiError(invented, 'anything'), CONTEXT)).toThrow(UnmappedErrorCodeError);
	});
});

describe('what crosses the boundary', () => {
	it('serialises through the shared envelope, with the request id and version', async () => {
		const response = errorResponse(
			new ApiError('REVISION_CONFLICT', 'The note changed after it was read.', { retryable: false }),
			CONTEXT,
		);
		const body = await bodyOf(response);

		expect(response.status).toBe(409);
		expect(body['ok']).toBe(false);
		expect(body['meta']).toEqual({ request_id: 'req_test', api_version: API_VERSION, warnings: [] });
		expect(body['error']).toEqual({
			code: 'REVISION_CONFLICT',
			message: 'The note changed after it was read.',
			retryable: false,
			recovery: null,
		});
	});

	it('publishes JSON', () => {
		expect(errorResponse(new ApiError('INTERNAL_ERROR', 'x'), CONTEXT).headers.get('content-type')).toBe(
			'application/json; charset=utf-8',
		);
	});

	it('carries a typed failure through unchanged, recovery hint and all', async () => {
		const response = errorResponse(
			new ApiError('PERMISSION_DENIED', 'This credential does not hold vault:update.', {
				retryable: false,
				recovery: { action: 'mint_credential', parameters: { scopes: ['vault:update'] } },
			}),
			CONTEXT,
		);
		const body = await bodyOf(response);

		expect(response.status).toBe(403);
		expect(body['error']).toEqual({
			code: 'PERMISSION_DENIED',
			message: 'This credential does not hold vault:update.',
			retryable: false,
			recovery: { action: 'mint_credential', parameters: { scopes: ['vault:update'] } },
		});
	});

	it('replaces a third-party failure wholesale: no path, no wording, no stack', async () => {
		// Exactly the shape the reference project shipped in four places: a raw
		// `e.message` from a plugin, carrying an absolute host path.
		const thrown = new Error(
			"ENOENT: no such file or directory, open '/Users/someone/Library/Obsidian/Vault/Notes/Alpha.md' " +
				'(dataview: table not found)',
		);
		thrown.stack = 'Error: boom\n    at dataviewQuery (/Users/someone/plugin/main.js:4412:19)\n    at async run (/x.js:1:1)';

		const response = errorResponse(thrown, CONTEXT);
		const serialised = await response.text();

		expect(response.status).toBe(500);
		expect(serialised).not.toContain('/Users/someone');
		expect(serialised).not.toContain('dataview');
		expect(serialised).not.toContain('ENOENT');
		expect(serialised).not.toContain('main.js');
		expect(serialised).not.toMatch(/\bat \w+/);
		expect(serialised).not.toContain('stack');
	});

	it('reports an unattributable failure as retryable, because that is the honest answer', async () => {
		// The caller can do nothing except try again, so `retryable: false` would
		// tell an agent to give up on a fault that was never its fault.
		const body = await bodyOf(errorResponse(new TypeError('x is not a function'), CONTEXT));

		expect(body['error']).toEqual({
			code: 'INTERNAL_ERROR',
			message: 'The request could not be completed. No internal detail is reported.',
			retryable: true,
			recovery: null,
		});
	});

	it('handles a thrown value that is not an Error at all', () => {
		// A rejected `undefined`, or a plugin resolving with a string, must not
		// become a crash inside the error path — which is the one place a crash
		// produces an empty body and no status at all.
		const response = errorResponse('a bare string', CONTEXT);

		expect(response.status).toBe(500);
	});

	it('keeps `details` out of the body, which is where a host path would be', async () => {
		// `details` is developer-facing and `ErrorBody` declares no such field, so
		// anything a service put there — including a path — cannot be read back.
		const body = await bodyOf(
			errorResponse(
				new ApiError('INTERNAL_ERROR', 'Read failed.', {
					details: { path: '/Users/someone/Library/Obsidian/Vault/Notes/Alpha.md' },
				}),
				CONTEXT,
			),
		);

		expect(JSON.stringify(body)).not.toContain('/Users/someone');
		expect(body['error']).not.toHaveProperty('details');
	});

	it('challenges a 401 and challenges nothing else', () => {
		const challenge = (code: ErrorCode): string | null =>
			errorResponse(new ApiError(code, 'x'), CONTEXT).headers.get('www-authenticate');

		expect(challenge('AUTH_REQUIRED')).toBe('Bearer realm="multi-agent-mcp"');
		expect(challenge('PERMISSION_DENIED')).toBeNull();
		expect(challenge('TRANSPORT_DISABLED')).toBeNull();
	});
});

describe('retry_after_ms', () => {
	it('survives in the body, on the recovery hint that is published anyway', async () => {
		// This is the shape `src/core/ratelimit.ts` raises: the wait is in the hint
		// because an agent acts on the hint.
		const response = errorResponse(
			new ApiError('RATE_LIMITED', 'File-read budget exhausted for this credential.', {
				retryable: true,
				recovery: { action: 'retry_after_delay', parameters: { retry_after_ms: 250, limit: 'file_reads' } },
			}),
			CONTEXT,
		);
		const body = await bodyOf(response);

		expect(response.status).toBe(429);
		expect(body['error']).toMatchObject({
			recovery: { action: 'retry_after_delay', parameters: { retry_after_ms: 250 } },
		});
		expect(response.headers.get(RETRY_AFTER_MS_HEADER)).toBe('250');
	});

	it('survives in a header when only `details` carried it', async () => {
		// `details` never crosses the envelope, so the header is the only way a wait
		// recorded there can reach a caller. Omitting it would lose the number.
		const response = errorResponse(
			new ApiError('RATE_LIMITED', 'The in-flight cap is full.', {
				retryable: true,
				details: { retry_after_ms: 1234, scope: 'in_flight_cap' },
			}),
			CONTEXT,
		);

		expect(response.headers.get(RETRY_AFTER_MS_HEADER)).toBe('1234');
	});

	it('reads the hint in preference to `details`, so the published one wins', () => {
		// The two disagree only if a raiser is buggy, and when they do the value an
		// agent can act on is the one in the published hint.
		const error = new ApiError('RATE_LIMITED', 'x', {
			recovery: { action: 'retry_after_delay', parameters: { retry_after_ms: 900 } },
			details: { retry_after_ms: 5 },
		});

		expect(retryAfterMsOf(error)).toBe(900);
	});

	it('rounds a fractional wait up, because rounding down promises less time than is needed', () => {
		const error = new ApiError('RATE_LIMITED', 'x', {
			details: { retry_after_ms: 0.2 },
		});

		expect(retryAfterMsOf(error)).toBe(1);
	});

	it('reports no wait rather than a nonsense one', () => {
		// A `NaN`, a negative, or a string in the slot is a bug in whoever raised the
		// error. Passing it on would make the bug reachable from a client, and the
		// agent would busy-wait on it.
		for (const value of [Number.NaN, -1, 'soon', null, undefined, {}]) {
			const error = new ApiError('RATE_LIMITED', 'x', { details: { retry_after_ms: value } });
			expect(retryAfterMsOf(error)).toBeNull();
		}
	});

	it('reports no wait, and sends no header, for an error that asks for none', () => {
		const response = errorResponse(new ApiError('NOTE_NOT_FOUND', 'x'), CONTEXT);

		expect(retryAfterMsOf(new ApiError('NOTE_NOT_FOUND', 'x'))).toBeNull();
		expect(response.headers.get(RETRY_AFTER_MS_HEADER)).toBeNull();
	});

	it('sends a zero wait rather than dropping it', () => {
		// Zero is a real answer — "affordable now" — and dropping it would be
		// indistinguishable from "no answer", which is what a client checks first.
		const response = errorResponse(
			new ApiError('RATE_LIMITED', 'x', { details: { retry_after_ms: 0 } }),
			CONTEXT,
		);

		expect(response.headers.get(RETRY_AFTER_MS_HEADER)).toBe('0');
	});
});
