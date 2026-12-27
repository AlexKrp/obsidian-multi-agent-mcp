import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ApiError, ERROR_CODES } from '../../src/types.js';

/**
 * The error-code registry, held against the document that defines it.
 *
 * `src/types.ts` listed eighteen codes while docs/internal/api-contract.md listed twenty:
 * `TRANSPORT_DISABLED` and `FILE_LOCKED` were documented and never declared. The
 * repository's rule is that a code is added to the doc in the same change that
 * introduces it, so the doc was ahead of the code — and nothing failed. That is the
 * shape of the defect this repository has already paid for once: `isDesktopOnly`
 * disagreed across three documents and the manifest for a whole commit before
 * anyone noticed.
 *
 * So the relationship is asserted here rather than promised in a comment. Both
 * directions are covered — a code in the registry and not the doc, and a code in
 * the doc and not the registry — and so is reordering, because a registry whose
 * order disagrees with the doc is a registry two agents will read differently.
 */

const DOC_PATH = join(resolve(import.meta.dirname, '..', '..'), 'docs', 'internal', 'api-contract.md');

/**
 * The heading, then the first fenced block beneath it.
 *
 * Anchoring on the heading matters: `docs/internal/api-contract.md` mentions "stable error
 * codes" in prose and links to the section, so a bare first-match search would
 * happily parse the wrong fence and report a confident, wrong answer. The `m` flag
 * matters too — without it `^` only matches the start of the file, and the test
 * fails on a document that has not changed.
 *
 * The fence may be tagged `text`, untagged, or `txt`, because that is the one
 * reformat a maintainer might reasonably apply. Everything else is required: the
 * heading text, and one non-blank line per code. A block reformatted into a table
 * or a bullet list fails, loudly, with a message that says what to do instead —
 * which is the right outcome, since a parser that cannot find its block cannot
 * report whether the registry agrees with it.
 */
const SECTION =
	/^#{2,3}[ \t]+Stable error codes[ \t]*\r?\n(?:[ \t]*\r?\n)*```(?:text|txt)?[ \t]*\r?\n([\s\S]*?)```/m;

/** A stable error code, and nothing that merely resembles one. */
const CODE_SHAPE = /^[A-Z][A-Z0-9_]*$/;

function documentedErrorCodes(): readonly string[] {
	const source = readFileSync(DOC_PATH, 'utf8');
	const block = SECTION.exec(source)?.[1];
	if (block === undefined) {
		throw new Error(
			'docs/internal/api-contract.md no longer has a "Stable error codes" heading followed by a ' +
				'```text fence of codes. Either the heading was renamed, the fence was reformatted, ' +
				'or the list moved to another file — all three are doc edits that must update this ' +
				'test in the same change, because a parser that cannot find its block cannot report ' +
				'whether the registry agrees with it.',
		);
	}
	return block
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
}

describe('documented error codes', () => {
	it('matches the registry exactly, in order', () => {
		expect([...ERROR_CODES]).toEqual([...documentedErrorCodes()]);
	});

	it('declares twenty-two codes, and the count is a deliberate edit', () => {
		// Also guards the parse: a regex that matched the wrong fence would return a
		// list of a very different length, and this failure says which it was.
		//
		// The number is spelled out so that adding or removing a code cannot pass as a
		// no-op: the parity assertion above is satisfied by both sides drifting together.
		expect(ERROR_CODES).toHaveLength(22);
		expect(documentedErrorCodes()).toHaveLength(22);
	});

	it('lists only codes in the doc, so a stray line fails with a readable message', () => {
		for (const line of documentedErrorCodes()) {
			expect(line, `"${line}" in the documented block is not an error code`).toMatch(CODE_SHAPE);
		}
	});

	it('has no duplicate, which the doc cannot show and a registry easily can', () => {
		expect(new Set(ERROR_CODES).size).toBe(ERROR_CODES.length);
		const seen = new Set<string>();
		const duplicates = documentedErrorCodes().filter((code) => {
			if (seen.has(code)) {
				return true;
			}
			seen.add(code);
			return false;
		});
		expect(duplicates).toEqual([]);
	});

	it('constructs an ApiError from every code, so no entry is unspellable', () => {
		for (const code of ERROR_CODES) {
			expect(new ApiError(code, 'message').code).toBe(code);
		}
	});
});

describe('the codes the registry was missing', () => {
	it('declares TRANSPORT_DISABLED', () => {
		expect(ERROR_CODES).toContain('TRANSPORT_DISABLED');
	});

	it('declares FILE_LOCKED', () => {
		expect(ERROR_CODES).toContain('FILE_LOCKED');
	});

	it('marks a held lock retryable, because an unchanged retry can succeed', () => {
		// docs/internal/api-contract.md specifies retryable: true for a write meeting a held
		// lock: the lock is released on its own schedule, so waiting is a real remedy.
		expect(new ApiError('FILE_LOCKED', 'A peer holds this path.').retryable).toBe(true);
	});

	it('marks a disabled transport unretryable, because resending cannot change a setting', () => {
		// The contrast is the reason the two codes exist rather than one. Marking
		// this retryable would invite a client to loop on a request whose outcome is
		// decided by a person opening the settings tab.
		expect(new ApiError('TRANSPORT_DISABLED', 'The MCP transport is disabled.').retryable).toBe(
			false,
		);
	});

	it('lets an explicit option override the default in both directions', () => {
		expect(new ApiError('FILE_LOCKED', 'm', { retryable: false }).retryable).toBe(false);
		expect(new ApiError('TRANSPORT_DISABLED', 'm', { retryable: true }).retryable).toBe(true);
	});
});