/**
 * Opaque pagination cursors.
 *
 * A cursor is a position in the answer to one question. It is refused for another question, whose results it says
 * nothing about. It also carries the vault revision it was made at. When the vault changed since, the position is
 * still followed, and `pageOf` says so in a warning: every edit in the vault makes a new revision, so a refusal
 * would send an agent back to the first page for as long as the user types.
 *
 * The encoding is deterministic: no randomness, no timestamp, and a fixed key order. It is opaque to the client but
 * not a secret, and it carries nothing about the vault beyond an offset, a revision, and the question.
 *
 * This module imports nothing from `obsidian`. See docs/internal/api-contract.md, "Pagination, limits, and truncation".
 */

import { ApiError } from '../errors.js';

/** A pagination position together with the vault revision it was taken from. */
export interface Cursor {
	readonly offset: number;
	readonly vaultRevision: number;
	/**
	 * Fingerprint of the question this cursor pages through.
	 *
	 * `docs/internal/audit-repository.md` R-005: without it, a cursor is a bare offset, so replaying
	 * one against a *different* query silently sliced a different result set. If that set had
	 * fewer rows than the offset, `takePage` clamped, `more` came out false, and the response
	 * was `{results: []}` with `truncated: false` — an empty answer indistinguishable from a
	 * complete one. A cursor from `/v1/search/text` was equally valid on `/v1/search/metadata`.
	 *
	 * The search services pass their existing cache key, which is already a canonical
	 * fingerprint of service, query, filters and budget, so this costs one field rather than
	 * a second notion of "the same question".
	 */
	readonly scope: string;
}

/** A bad revision makes every position suspect, so the recovery is to start over. */
const REVISION_FAILURE = 'restart_pagination' as const;
/** A bad offset is a position that cannot be paged from, not a broken cursor. */
const OFFSET_FAILURE = 'revalidate_offset' as const;

type CursorRecoveryAction = typeof REVISION_FAILURE | typeof OFFSET_FAILURE;

function requireCount(name: string, value: number, action: CursorRecoveryAction): void {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new ApiError('INVALID_ARGUMENT', `The cursor ${name} is not a usable value.`, {
			retryable: false,
			recovery: {
				action,
				parameters: { parameter: 'cursor', field: name },
			},
			details: { field: name, value: String(value) },
		});
	}
}

function malformedCursor(): ApiError {
	return new ApiError('INVALID_ARGUMENT', 'The cursor is not a cursor this API issued.', {
		retryable: false,
		recovery: {
			action: 'restart_pagination',
			parameters: { parameter: 'cursor' },
		},
		details: { cursor_encoding: 'base64url' },
	});
}

/** A cursor that belongs to a different question: the caller has two paginations interleaved. */
function foreignScope(): ApiError {
	return new ApiError(
		'INVALID_ARGUMENT',
		'The cursor was issued for a different query, so its position does not refer to the results of this request.',
		{
			retryable: false,
			recovery: {
				action: 'restart_pagination',
				parameters: { parameter: 'cursor' },
			},
			details: { reason: 'scope_mismatch' },
		},
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Encode a cursor.
 *
 * The payload is built from a template literal rather than `JSON.stringify` on an
 * object: fixed key order and fixed shape, byte for byte, every time. The keys
 * are one character because base64 inflates by a third and a cursor travels in a
 * query string on every page request — it is spent from a context window too.
 * Only ASCII is ever encoded, which is what makes `btoa` safe here: it operates
 * on latin1, and a non-ASCII payload would be a bug this module prevents by
 * construction.
 *
 * Invalid input is rejected with the same typed error the decoder uses. An
 * invalid cursor handed to the *encoder* is an internal bug rather than caller
 * input, so this doubles as an assertion — but there is deliberately only one
 * guard and one message for a bad number.
 */
export function encodeCursor(cursor: Cursor): string {
	requireCount('offset', cursor.offset, OFFSET_FAILURE);
	requireCount('vaultRevision', cursor.vaultRevision, REVISION_FAILURE);
	// `scope` is escaped rather than interpolated: it is a caller-influenced string (the
	// cache key contains the query), and a `"` in it would otherwise produce a payload that
	// no longer parses — a cursor that fails on the round trip it was just built for.
	const payload =
		`{"o":${String(cursor.offset)},"r":${String(cursor.vaultRevision)},` +
		`"s":${JSON.stringify(cursor.scope)}}`;
	return btoa(payload).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Decode a cursor and check that it belongs to this question. Whether the vault changed since is for the caller
 * to compare and say.
 *
 * The failures have distinct messages, because they call for different responses:
 *
 * | Failure | Meaning | Recovery |
 * | --- | --- | --- |
 * | `restart_pagination` | Not a cursor at all: bad charset, bad JSON, wrong shape, or a field of the wrong type | Re-issue the request without a cursor |
 * | `revalidate_offset` | A cursor we issued, carrying an offset that is negative, fractional, or otherwise not a position | Start again from the first page; do not page from this offset |
 * | `restart_pagination` | A valid cursor for a different query, filter set, or budget | Drop the cursor and page this question from its first page |
 *
 * Decoding is tolerant of trailing `=` padding on the way in, because a client
 * that round-trips a cursor through a URL-decoder should not be punished, and
 * strict on the way out, because `encodeCursor` never emits padding. Unknown
 * payload fields are ignored rather than rejected, so a cursor minted by a future
 * build that adds one is still readable by this one.
 */
export function decodeCursor(value: string, expectedScope: string): Cursor {
	if (!/^[A-Za-z0-9_-]+={0,2}$/.test(value)) {
		throw malformedCursor();
	}

	const unpadded = value.replace(/=+$/, '');
	const padded = unpadded.padEnd(unpadded.length + ((4 - (unpadded.length % 4)) % 4), '=');

	let decoded: string;
	try {
		decoded = atob(padded);
	} catch {
		throw malformedCursor();
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(decoded) as unknown;
	} catch {
		throw malformedCursor();
	}

	if (!isRecord(parsed)) {
		throw malformedCursor();
	}

	const offset = parsed['o'];
	const vaultRevision = parsed['r'];
	// A field of the wrong type means this was never one of our cursors, so it is
	// a malformation rather than an unusable position.
	if (typeof offset !== 'number' || typeof vaultRevision !== 'number') {
		throw malformedCursor();
	}
	if (!Number.isSafeInteger(vaultRevision) || vaultRevision < 0) {
		throw malformedCursor();
	}
	if (!Number.isSafeInteger(offset) || offset < 0) {
		throw new ApiError('INVALID_ARGUMENT', 'The cursor offset is not a usable position.', {
			retryable: false,
			recovery: {
				action: 'revalidate_offset',
				parameters: { parameter: 'cursor', field: 'offset' },
			},
			details: { offset: String(offset) },
		});
	}
	const scope = parsed['s'];
	// Absent rather than mismatched, so a cursor minted before this field existed reads as
	// the *foreign* one and is refused with the recovery that applies — dropping it and
	// paging from the first page. Refusing is the safe direction: continuing would resume a
	// question we cannot identify.
	if (typeof scope !== 'string' || scope !== expectedScope) {
		throw foreignScope();
	}

	return Object.freeze({ offset, vaultRevision, scope });
}