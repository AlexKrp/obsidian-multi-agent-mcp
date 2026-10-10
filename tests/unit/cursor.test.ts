import { describe, expect, it } from 'vitest';

import { decodeCursor, encodeCursor, type Cursor } from '../../src/core/cursor.js';
import { ApiError } from '../../src/errors.js';

/**
 * Mint a cursor payload by hand, bypassing the encoder's own validation, so the
 * decoder's failure paths can be reached. Only the tests may do this.
 */
/** The fingerprint these tests page through; any other one is a different question. */
const Q = 'test-question';

function forge(payload: unknown): string {
	const json = typeof payload === 'string' ? payload : JSON.stringify(payload);
	return Buffer.from(json, 'utf8').toString('base64url');
}

function decodeFailure(value: string, currentVaultRevision = 7): ApiError {
	try {
		decodeCursor(value, currentVaultRevision, Q);
	} catch (error) {
		expect(error).toBeInstanceOf(ApiError);
		const api = error as ApiError;
		expect(api.code).toBe('INVALID_ARGUMENT');
		expect(api.retryable).toBe(false);
		return api;
	}
	throw new Error('expected the cursor to be rejected');
}

describe('cursor round trip', () => {
	const offsets = [0, 1, 19, 20, 1999, 1_000_000];

	it.each(offsets)('decodes back to offset %i', (offset) => {
		const cursor: Cursor = { offset, vaultRevision: 7, scope: Q };
		expect(decodeCursor(encodeCursor(cursor), 7, Q)).toEqual(cursor);
	});

	it('decodes a cursor minted against revision zero', () => {
		const cursor: Cursor = { offset: 3, vaultRevision: 0, scope: Q };
		expect(decodeCursor(encodeCursor(cursor), 0, Q)).toEqual(cursor);
	});

	it('returns a frozen value', () => {
		const decoded = decodeCursor(encodeCursor({ offset: 5, vaultRevision: 7, scope: Q }), 7, Q);
		expect(Object.isFrozen(decoded)).toBe(true);
	});

	it('carries no vault content, only a position, a revision, and a fingerprint', () => {
		const encoded = encodeCursor({ offset: 12, vaultRevision: 7, scope: Q });
		expect(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))).toEqual({
			o: 12,
			r: 7,
			s: Q,
		});
	});
});

describe('cursor encoding', () => {
	it('is deterministic across calls', () => {
		const cursor: Cursor = { offset: 42, vaultRevision: 7, scope: Q };
		expect(encodeCursor(cursor)).toBe(encodeCursor(cursor));
		expect(encodeCursor({ ...cursor })).toBe(encodeCursor(cursor));
	});

	it('is a single-segment base64url token', () => {
		for (const offset of [0, 1, 5, 50, 500, 5000, 50000]) {
			const encoded = encodeCursor({ offset, vaultRevision: 7, scope: Q });
			expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
			expect(encoded).not.toMatch(/[+/=]/);
		}
	});

	it('rejects an unusable position or revision at the encoder', () => {
		expect(() => encodeCursor({ offset: -1, vaultRevision: 7, scope: Q })).toThrow(ApiError);
		expect(() => encodeCursor({ offset: 1.5, vaultRevision: 7, scope: Q })).toThrow(ApiError);
		expect(() => encodeCursor({ offset: 1, vaultRevision: -1, scope: Q })).toThrow(ApiError);
	});
});

describe('the cursor is bound to its question', () => {
	// `docs/audit-repository.md` R-005. A cursor was a bare offset, so replaying one against
	// a different query silently sliced a different result set — and when that set was
	// shorter, the offset clamped and the response was an empty page claiming to be complete.
	it('refuses a cursor minted for a different query', () => {
		const foreign = encodeCursor({ offset: 20, vaultRevision: 7, scope: 'search_text|other' });

		const error = decodeFailure(foreign);
		expect(error.details?.reason).toBe('scope_mismatch');
		expect(error.recovery?.action).toBe('restart_pagination');
	});

	it('refuses a cursor minted before the fingerprint existed', () => {
		// Absent rather than mismatched, so an old cursor is refused by the same recovery
		// that applies: drop it and page from the first page.
		const legacy = forge({ o: 20, r: 7 });

		expect(decodeFailure(legacy).details?.reason).toBe('scope_mismatch');
	});

	it('survives a query containing a quote, which would otherwise break the payload', () => {
		// A double quote in the query must not break the payload: `scope` is escaped by
		// `JSON.stringify`, so a cursor built from it still parses on the way back.
		const awkward = 'search_text|q="he said "hi""';
		const encoded = encodeCursor({ offset: 1, vaultRevision: 7, scope: awkward });

		expect(decodeCursor(encoded, 7, awkward).scope).toBe(awkward);
	});
});

describe('cursor rejection', () => {
	it('rejects input that is not a cursor at all', () => {
		expect(decodeFailure('!!! not base64 !!!').recovery?.action).toBe('restart_pagination');
		expect(decodeFailure(forge('this is not json')).recovery?.action).toBe('restart_pagination');
		expect(decodeFailure(forge([1, 2, 3])).recovery?.action).toBe('restart_pagination');
		expect(decodeFailure(forge('"a string"')).recovery?.action).toBe('restart_pagination');
		expect(decodeFailure(forge({})).recovery?.action).toBe('restart_pagination');
		expect(decodeFailure(forge({ o: '3', r: 7 })).recovery?.action).toBe('restart_pagination');
		expect(decodeFailure(forge({ o: 3 })).recovery?.action).toBe('restart_pagination');
	});

	it('rejects a negative offset as an unusable position', () => {
		const error = decodeFailure(forge({ o: -1, r: 7 }));
		expect(error.recovery?.action).toBe('revalidate_offset');
		expect(error.details).toEqual({ offset: '-1' });
	});

	it('rejects a non-integer offset as an unusable position', () => {
		expect(decodeFailure(forge({ o: 1.5, r: 7 })).recovery?.action).toBe('revalidate_offset');
		expect(decodeFailure(forge({ o: 1e21, r: 7 })).recovery?.action).toBe('revalidate_offset');
	});

	it('treats a field of the wrong type as a malformation, not a bad position', () => {
		// JSON has no NaN, so a null offset is the closest a forged cursor gets to
		// one. It is not a position at all, which is a different diagnosis.
		expect(decodeFailure(forge({ o: null, r: 7 })).recovery?.action).toBe('restart_pagination');
	});

	it('rejects a cursor minted against a different vault revision', () => {
		const behind = decodeFailure(forge({ o: 0, r: 6 }), 7);
		expect(behind.recovery?.action).toBe('refetch_first_page');
		expect(behind.details).toEqual({ cursor_vault_revision: '6', current_vault_revision: '7' });

		const ahead = decodeFailure(forge({ o: 0, r: 8 }), 7);
		expect(ahead.recovery?.action).toBe('refetch_first_page');
		expect(ahead.details).toEqual({ cursor_vault_revision: '8', current_vault_revision: '7' });
	});

	it('gives each distinguishable failure its own message', () => {
		const malformed = decodeFailure('!!! not base64 !!!');
		const badOffset = decodeFailure(forge({ o: -1, r: 7, s: Q }));
		const stale = decodeFailure(encodeCursor({ offset: 0, vaultRevision: 6, scope: Q }), 7);
		const foreign = decodeFailure(encodeCursor({ offset: 0, vaultRevision: 7, scope: 'other' }), 7);

		const all = [malformed, badOffset, stale, foreign];
		expect(new Set(all.map((error) => error.message)).size).toBe(4);
		// Three distinct *actions*, not four: a foreign scope and a malformed cursor are both
		// fixed by dropping the cursor, and a caller told two different things about that is
		// worse than a caller told one thing twice.
		expect(new Set(all.map((error) => error.recovery?.action)).size).toBe(3);
	});

	it('tolerates padding on the way in and ignores unknown fields', () => {
		const padded = `${encodeCursor({ offset: 4, vaultRevision: 7, scope: Q })}==`;
		expect(decodeCursor(padded, 7, Q)).toEqual({ offset: 4, vaultRevision: 7, scope: Q });
		// A field this build does not know about is still ignored — which is why the
		// fingerprint is matched, not the field *set*. A cursor minted by a build with one
		// more field must keep working.
		expect(decodeCursor(forge({ o: 4, r: 7, s: Q, future: true }), 7, Q)).toEqual({
			offset: 4,
			vaultRevision: 7,
			scope: Q,
		});
	});
});