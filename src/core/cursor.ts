/**
 * Opaque, vault-revision-bound pagination cursors.
 *
 * A cursor is a position in a result set, and a result set is derived from the
 * vault. Search results are cached under `(query, filters, budget,
 * vault_revision)` and invalidated **wholesale** on any vault change, so a cursor
 * that outlived a vault revision points at a set that no longer exists. Following
 * it would silently skip or repeat results, which is exactly the failure mode
 * this repository treats as its worst: an agent confidently acting on a half
 * answer.
 *
 * So a cursor carries the `vaultRevision` it was minted against, and decoding
 * one against a different current revision is refused rather than honoured.
 *
 * The encoding is deterministic: no randomness, no timestamp, no counter, and a
 * fixed key order. The same cursor therefore encodes to the same string every
 * time, which is what makes a cursor safe to cache, log, and compare. It is
 * opaque to the client — a caller must echo it back verbatim and never parse it —
 * but it is not a secret, and it carries nothing about the vault beyond an offset
 * and a revision number.
 *
 * ## Why a version mismatch is `INVALID_ARGUMENT`
 *
 * Every other code in the registry is wrong for this condition, and picking one
 * of them would send an agent to fix the wrong thing:
 *
 * - `REVISION_CONFLICT` is a *write* precondition: note content changed between
 *   an agent's read and its write. No write is happening here.
 * - `PLAN_EXPIRED` is about change plans. A cursor is not a plan.
 * - `RESULT_LIMIT_EXCEEDED` is about a request that exceeded a bound. Nothing was
 *   exceeded; the results simply moved.
 * - `RATE_LIMITED` is about contention. The vault is not busy.
 *
 * A cursor is a caller-supplied argument that is no longer a well-formed
 * argument: a position is only meaningful relative to the result set it was taken
 * from, and that set no longer exists. That is an argument problem, so the code
 * is `INVALID_ARGUMENT`, with `retryable: false` — retrying the identical request
 * would fail identically — and a recovery action that names the restart.
 *
 * This module imports nothing from `obsidian`, so it is testable without an
 * Obsidian runtime. See docs/concurrency.md, "Shared result cache", and
 * docs/api-contract.md, "Pagination, limits, and truncation".
 */

import { ApiError } from '../errors.js';

/** A pagination position together with the vault revision it was taken from. */
export interface Cursor {
	readonly offset: number;
	readonly vaultRevision: number;
	/**
	 * Fingerprint of the question this cursor pages through.
	 *
	 * `docs/audit-repository.md` R-005: without it, a cursor is a bare offset, so replaying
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

/**
 * A cursor that belongs to a different question.
 *
 * Distinct from `staleCursor` because the remedy differs in what the caller must remember:
 * a stale revision is fixed by refetching, while a foreign scope means the caller has two
 * paginations interleaved and must not page one from the other's cursor.
 */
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

function staleCursor(cursorRevision: number, currentVaultRevision: number): ApiError {
	return new ApiError(
		'INVALID_ARGUMENT',
		'The cursor was issued against a different vault revision, so its position no longer refers to the same results.',
		{
			retryable: false,
			recovery: {
				action: 'refetch_first_page',
				parameters: { parameter: 'cursor' },
			},
			details: {
				cursor_vault_revision: String(cursorRevision),
				current_vault_revision: String(currentVaultRevision),
			},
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
 * Decode a cursor and check it against the current vault revision.
 *
 * Three failures are distinguishable, with three distinct messages and three
 * distinct recovery actions, because they call for different responses:
 *
 * | Failure | Meaning | Recovery |
 * | --- | --- | --- |
 * | `restart_pagination` | Not a cursor at all: bad charset, bad JSON, wrong shape, or a field of the wrong type | Re-issue the request without a cursor |
 * | `revalidate_offset` | A cursor we issued, carrying an offset that is negative, fractional, or otherwise not a position | Start again from the first page; do not page from this offset |
 * | `refetch_first_page` | A valid cursor for a different vault revision | Fetch the first page; later pages are only valid within the new revision |
 * | `restart_pagination` | A valid cursor for a different query, filter set, or budget | Drop the cursor and page this question from its first page |
 *
 * Decoding is tolerant of trailing `=` padding on the way in, because a client
 * that round-trips a cursor through a URL-decoder should not be punished, and
 * strict on the way out, because `encodeCursor` never emits padding. Unknown
 * payload fields are ignored rather than rejected, so a cursor minted by a future
 * build that adds one is still readable by this one.
 */
export function decodeCursor(value: string, currentVaultRevision: number, expectedScope: string): Cursor {
	requireCount('currentVaultRevision', currentVaultRevision, REVISION_FAILURE);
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
	if (vaultRevision !== currentVaultRevision) {
		throw staleCursor(vaultRevision, currentVaultRevision);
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