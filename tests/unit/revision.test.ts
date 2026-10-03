import { describe, expect, it } from 'vitest';

import {
	isRevision,
	REVISION_PREFIX,
	revisionOf,
	revisionsEqual,
	SHORT_REVISION_HEX_CHARS,
	shortRevision,
} from '../../src/core/vault/revision.js';

/**
 * A fixed fixture with its digest computed once, outside the implementation, by
 *
 *     printf '%s' '# Release Plan
 *
 * - ship the contract first
 * ' | shasum -a 256
 *
 * Hardcoding it is the point: a regression that changed the encoding, the digest
 * algorithm, or the prefix would otherwise still produce *a* stable-looking
 * revision, and every agent would quietly start sending a precondition that can
 * never match.
 */
const FIXTURE = '# Release Plan\n\n- ship the contract first\n';
const FIXTURE_REVISION =
	'sha256:5fbadcb6e4a0db18680194548d9c04e02666675acf02124e1c167643d04434e9';

/** The well-known digest of zero bytes, computed independently the same way. */
const EMPTY_REVISION =
	'sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

describe('revisionOf', () => {
	it('produces the exact digest of a fixed string', () => {
		expect(revisionOf(FIXTURE)).toBe(FIXTURE_REVISION);
	});

	it('is deterministic across calls', () => {
		expect(revisionOf(FIXTURE)).toBe(revisionOf(FIXTURE));
	});

	it('prefixes the digest with the documented revision scheme', () => {
		expect(revisionOf(FIXTURE).startsWith(REVISION_PREFIX)).toBe(true);
		expect(REVISION_PREFIX).toBe('sha256:');
	});

	it('emits 64 lowercase hex characters after the prefix', () => {
		expect(revisionOf(FIXTURE)).toMatch(/^sha256:[0-9a-f]{64}$/);
	});

	it('gives different content different revisions', () => {
		expect(revisionOf(FIXTURE)).not.toBe(revisionOf(`${FIXTURE} `));
		expect(revisionOf('# Release Plan')).not.toBe(revisionOf('# release plan'));
	});

	it('distinguishes content differing only in trailing whitespace', () => {
		// An agent appending a single newline must invalidate the precondition, or
		// a concurrent append would be lost silently.
		expect(revisionOf('note')).not.toBe(revisionOf('note\n'));
	});

	it('treats empty content as a real note with a real revision', () => {
		expect(revisionOf('')).toBe(EMPTY_REVISION);
		expect(isRevision(revisionOf(''))).toBe(true);
		expect(revisionOf('')).not.toBe(revisionOf('\n'));
	});

	it('hashes UTF-8 bytes, not UTF-16 code units', () => {
		// メモ + newline, from `printf '%s\n' 'メモ' | shasum -a 256`. A
		// code-unit implementation would produce a different digest here, because
		// each of these characters is a surrogate pair.
		expect(revisionOf('メモ\n')).toBe(
			'sha256:5a3de531efc9df57994b60b3f4f1799281b342871872539fd30ab27f04e11e2f',
		);
	});

	it('gives a multi-byte string a well-formed, stable revision', () => {
		const revision = revisionOf('Ünïcödé メモ 🎯\n');
		expect(isRevision(revision)).toBe(true);
		expect(revisionOf('Ünïcödé メモ 🎯\n')).toBe(revision);
		expect(revision).not.toBe(revisionOf('Unicode'));
	});
});

describe('isRevision', () => {
	it('accepts a well-formed revision', () => {
		expect(isRevision(revisionOf(FIXTURE))).toBe(true);
		expect(isRevision(revisionOf(''))).toBe(true);
		expect(isRevision(EMPTY_REVISION)).toBe(true);
	});

	it('rejects a value with no prefix', () => {
		expect(isRevision('5fbadcb6e4a0db18680194548d9c04e02666675acf02124e1c167643d04434e9')).toBe(false);
	});

	it('rejects a wrong prefix', () => {
		expect(isRevision('md5:5fbadcb6e4a0db18680194548d9c04e02666675acf02124e1c167643d04434e9')).toBe(
			false,
		);
		expect(isRevision('sha1:abcd')).toBe(false);
		expect(isRevision('sha256:abcd')).toBe(false);
	});

	it('rejects an empty hash', () => {
		expect(isRevision('sha256:')).toBe(false);
	});

	it('rejects an empty string', () => {
		expect(isRevision('')).toBe(false);
	});

	it('rejects uppercase hex', () => {
		// Folding case here would let two strings that hash differently compare
		// equal as revisions, and the mismatch would only ever surface as a
		// permanent REVISION_CONFLICT.
		const uppercased = `${REVISION_PREFIX}5FBADCB6E4A0DB18680194548D9C04E02666675ACF02124E1C167643D04434E9`;
		expect(isRevision(uppercased)).toBe(false);
	});

	it('rejects a hash of the wrong length', () => {
		expect(isRevision(`${REVISION_PREFIX}${'0'.repeat(63)}`)).toBe(false);
		expect(isRevision(`${REVISION_PREFIX}${'0'.repeat(65)}`)).toBe(false);
	});

	it('rejects non-hex characters', () => {
		expect(isRevision(`${REVISION_PREFIX}${'z'.repeat(64)}`)).toBe(false);
		expect(isRevision(`${REVISION_PREFIX}${'0'.repeat(63)} `)).toBe(false);
		expect(isRevision(`${REVISION_PREFIX} ${'0'.repeat(64)}`)).toBe(false);
	});

	it('rejects a shortened revision', () => {
		expect(isRevision(shortRevision(revisionOf(FIXTURE)))).toBe(false);
	});
});

describe('revisionsEqual', () => {
	it('is true for the same revision', () => {
		expect(revisionsEqual(revisionOf(FIXTURE), revisionOf(FIXTURE))).toBe(true);
		expect(revisionsEqual(FIXTURE_REVISION, FIXTURE_REVISION)).toBe(true);
	});

	it('is false for different content', () => {
		expect(revisionsEqual(revisionOf(FIXTURE), revisionOf('other'))).toBe(false);
	});

	it('is false for an empty note against a non-empty one', () => {
		expect(revisionsEqual(revisionOf(''), revisionOf(FIXTURE))).toBe(false);
	});

	it('is case-sensitive, so an uppercase revision never matches', () => {
		expect(
			revisionsEqual(revisionOf(FIXTURE), revisionOf(FIXTURE).toUpperCase()),
		).toBe(false);
	});

	it('is false when one side is shortened', () => {
		expect(revisionsEqual(revisionOf(FIXTURE), shortRevision(revisionOf(FIXTURE)))).toBe(false);
	});
});

describe('shortRevision', () => {
	it('keeps the prefix, a few hex characters, and an ellipsis', () => {
		expect(shortRevision(FIXTURE_REVISION)).toBe('sha256:5fba\u2026');
	});

	it('keeps the documented number of hex characters', () => {
		const short = shortRevision(FIXTURE_REVISION);
		expect(short.length).toBe(REVISION_PREFIX.length + SHORT_REVISION_HEX_CHARS + 1);
	});

	it('is always a prefix of the full revision, so it identifies it in a log', () => {
		expect(FIXTURE_REVISION.startsWith(shortRevision(FIXTURE_REVISION).slice(0, -1))).toBe(true);
	});

	it('can never be mistaken for a usable revision', () => {
		for (const content of [FIXTURE, '', 'other', 'Ünïcödé メモ 🎯\n']) {
			const full = revisionOf(content);
			const short = shortRevision(full);
			expect(isRevision(short)).toBe(false);
			expect(revisionsEqual(full, short)).toBe(false);
		}
	});

	it('leaves a value that is not a revision visibly wrong', () => {
		expect(shortRevision('sha256:9f2c')).toBe('sha256:9f2c');
		expect(shortRevision('')).toBe('');
		expect(shortRevision('mtime-1758800000000')).toBe('mtime-1758800000000');
	});

	it('is idempotent on a value that is not a revision', () => {
		expect(shortRevision(shortRevision('not-a-revision'))).toBe('not-a-revision');
	});
});