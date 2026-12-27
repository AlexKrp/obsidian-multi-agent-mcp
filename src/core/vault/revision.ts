/**
 * Content-hash revisions.
 *
 * A revision is `sha256:` followed by the hash of a note's UTF-8 bytes. It is
 * deliberately not an mtime, a file size, a `stat` result, or anything read out
 * of the metadata cache: the cache is eventually consistent, and an agent must
 * see its own writes. A read-your-writes failure is a correctness bug, not a
 * caching nuance — see AGENTS.md, "Both, for a team of agents", and docs/internal/concurrency.md.
 *
 * That is what makes a revision a usable write precondition. Inside the
 * `vault.process` callback an agent's `expected_revision` is compared against the
 * content Obsidian hands it, in the same synchronous block as the mutation, so
 * nothing can interleave between the check and the write. A conflict raises
 * `REVISION_CONFLICT` and the agent re-reads; a lock timeout would instead be a
 * thing an agent cannot reason about.
 *
 * Pure and dependency-free apart from `node:crypto`, so it is testable without
 * an Obsidian runtime like everything else in `src/core/`.
 */

import { createHash } from 'node:crypto';

/** The prefix that makes a revision recognisable in a log line or a journal. */
export const REVISION_PREFIX = 'sha256:';

/** Hex characters sha256 emits. Also the revision's hash length. */
const HASH_HEX_LENGTH = 64;

/** Hex characters a shortened revision keeps. Logs only, never a precondition. */
export const SHORT_REVISION_HEX_CHARS = 4;

const ELLIPSIS = '\u2026';

/**
 * Built from `REVISION_PREFIX` so the two cannot disagree.
 *
 * Deliberately case-sensitive and length-exact. Uppercase hex is refused rather
 * than folded, because folding it would let two different strings compare equal
 * as revisions while hashing differently — the failure would then only surface
 * as a permanent `REVISION_CONFLICT`.
 */
const REVISION_PATTERN = new RegExp(
	`^${REVISION_PREFIX}[0-9a-f]{${HASH_HEX_LENGTH}}$`,
);

/**
 * The revision of a note's content: `sha256:<hex>` over the UTF-8 bytes.
 *
 * Deterministic and pure. Empty content is a legitimate input with a legitimate
 * revision — an empty note is a real note, and special-casing it would make a
 * cleared note indistinguishable from an unhashable one.
 */
export function revisionOf(content: string): string {
	return `${REVISION_PREFIX}${createHash('sha256').update(content, 'utf8').digest('hex')}`;
}

/** Whether a value is a well-formed revision, usable as a write precondition. */
export function isRevision(value: string): boolean {
	return REVISION_PATTERN.test(value);
}

/**
 * Whether two revisions are the same revision.
 *
 * Plain equality on purpose. A revision is a public content hash derived from
 * bytes the caller already holds, so there is no secret-length leak to close —
 * a constant-time comparison here would only obscure the obvious.
 */
export function revisionsEqual(a: string, b: string): boolean {
	return a === b;
}

/**
 * A shortened revision for a log line or a journal summary: `sha256:9f2c…`.
 *
 * Never usable as a revision — `isRevision` rejects the ellipsis — so a
 * shortened value can be shown without any chance of it being submitted as a
 * precondition that silently never matches.
 *
 * A value that is not a revision is returned unchanged rather than dressed up
 * as a plausible short revision, so a bug stays visible in the log.
 */
export function shortRevision(revision: string): string {
	if (!isRevision(revision)) {
		return revision;
	}
	const hex = revision.slice(REVISION_PREFIX.length, REVISION_PREFIX.length + SHORT_REVISION_HEX_CHARS);
	return `${REVISION_PREFIX}${hex}${ELLIPSIS}`;
}