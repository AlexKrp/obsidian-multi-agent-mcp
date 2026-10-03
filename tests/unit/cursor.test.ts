import { describe, expect, it } from 'vitest';

import { decodeCursor, encodeCursor, type Cursor } from '../../src/core/cursor.js';
import { ApiError } from '../../src/types.js';

/**
 * Mint a cursor payload by hand, bypassing the encoder's own validation, so the
 * decoder's failure paths can be reached. Only the tests may do this.
 */
function forge(payload: unknown): string {
	const json = typeof payload === 'string' ? payload : JSON.stringify(payload);
	return Buffer.from(json, 'utf8').toString('base64url');
}

function decodeFailure(value: string, currentVaultRevision = 7): ApiError {
	try {
		decodeCursor(value, currentVaultRevision);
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
		const cursor: Cursor = { offset, vaultRevision: 7 };
		expect(decodeCursor(encodeCursor(cursor), 7)).toEqual(cursor);
	});

	it('decodes a cursor minted against revision zero', () => {
		const cursor: Cursor = { offset: 3, vaultRevision: 0 };
		expect(decodeCursor(encodeCursor(cursor), 0)).toEqual(cursor);
	});

	it('returns a frozen value', () => {
		const decoded = decodeCursor(encodeCursor({ offset: 5, vaultRevision: 7 }), 7);
		expect(Object.isFrozen(decoded)).toBe(true);
	});

	it('carries no vault content, only a position and a revision', () => {
		const encoded = encodeCursor({ offset: 12, vaultRevision: 7 });
		expect(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))).toEqual({
			o: 12,
			r: 7,
		});
	});
});

describe('cursor encoding', () => {
	it('is deterministic across calls', () => {
		const cursor: Cursor = { offset: 42, vaultRevision: 7 };
		expect(encodeCursor(cursor)).toBe(encodeCursor(cursor));
		expect(encodeCursor({ ...cursor })).toBe(encodeCursor(cursor));
	});

	it('is a single-segment base64url token', () => {
		for (const offset of [0, 1, 5, 50, 500, 5000, 50000]) {
			const encoded = encodeCursor({ offset, vaultRevision: 7 });
			expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
			expect(encoded).not.toMatch(/[+/=]/);
		}
	});

	it('rejects an unusable position or revision at the encoder', () => {
		expect(() => encodeCursor({ offset: -1, vaultRevision: 7 })).toThrow(ApiError);
		expect(() => encodeCursor({ offset: 1.5, vaultRevision: 7 })).toThrow(ApiError);
		expect(() => encodeCursor({ offset: 1, vaultRevision: -1 })).toThrow(ApiError);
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

	it('gives the three failures three distinguishable messages and actions', () => {
		const malformed = decodeFailure('!!! not base64 !!!');
		const badOffset = decodeFailure(forge({ o: -1, r: 7 }));
		const stale = decodeFailure(encodeCursor({ offset: 0, vaultRevision: 6 }), 7);

		const actions = [malformed, badOffset, stale].map((error) => error.recovery?.action);
		expect(new Set(actions).size).toBe(3);
		expect(new Set([malformed, badOffset, stale].map((error) => error.message)).size).toBe(3);
	});

	it('tolerates padding on the way in and ignores unknown fields', () => {
		const padded = `${encodeCursor({ offset: 4, vaultRevision: 7 })}==`;
		expect(decodeCursor(padded, 7)).toEqual({ offset: 4, vaultRevision: 7 });
		expect(decodeCursor(forge({ o: 4, r: 7, future: true }), 7)).toEqual({
			offset: 4,
			vaultRevision: 7,
		});
	});
});