/**
 * The caller-supplied path policy.
 *
 * Every path that arrives in a request body or a query string passes through
 * `normalizeVaultPath` before it can reach `vault.getFileByPath`,
 * `vault.create`, `openLinkText`, or a template destination. The reference
 * project had no policy at all, so caller strings flowed straight into those
 * APIs; see AGENTS.md, "Do not repeat".
 *
 * ## Why this module keeps its own normaliser
 *
 * Everything under `src/core/` imports nothing from `obsidian`, which is what
 * makes the core testable without an Obsidian runtime
 * (.agent/skills/project/SKILL.md, "Layering invariants"). Importing
 * `normalizePath` here would put the security boundary itself behind a runtime
 * that CI does not have, so a normalisation change could only be caught by hand
 * in a running app.
 *
 * The cost of that decision is a second normaliser that could drift from
 * Obsidian's, so the mitigation is the parity table in
 * `tests/unit/paths.test.ts`: it pins this implementation to Obsidian's
 * documented behaviour one entry at a time. A parity entry proven wrong against
 * a real Obsidian is corrected in the same commit as this file, never on its
 * own.
 *
 * ## The policy, in order
 *
 * Exactly the order docs/security.md states: normalise, then reject an absolute
 * path, then `..` traversal, then a dot-prefixed segment, then an empty path.
 * The accepted result is vault-relative and forward-slashed.
 *
 * Two of those rules only coexist because normalisation *records* what it did
 * rather than hiding it. A `..` that resolves inside the vault — `Projects/../x`
 * — is still refused, because a caller-supplied `..` is a path-confusion
 * primitive: whether it is safe depends on how a later resolver treats it, and
 * an agent that emits one has a bug worth surfacing rather than a path worth
 * silently relocating.
 */

import { ApiError, type RecoveryHint } from '../../types.js';

/**
 * Why a path was refused. Structured and closed, so an agent can branch on the
 * cause without parsing a message.
 */
export type PathRejectionReason =
	| 'not_a_string'
	| 'absolute'
	| 'traversal'
	| 'dotfile'
	| 'empty';

/** Recovery action offered on every `INVALID_PATH`. */
export const PATH_RECOVERY_ACTION = 'retry_with_vault_relative_path';

/**
 * A fixed, valid vault-relative path used to show the accepted shape.
 *
 * Deliberately not the caller's rejected string: see `invalidPath` for why.
 */
const PATH_POLICY_EXAMPLE = 'Projects/Roadmap.md';

/** The policy, restated for an agent that has to construct the next call. */
const PATH_POLICY_SUMMARY =
	'vault-relative, forward slashes, no ".." segment, no dot-prefixed segment';

const SEPARATOR_RUN = /[\\/]+/g;
const LEADING_SEPARATOR = /^[\\/]/;
const DRIVE_ROOT = /^[a-zA-Z]:/;
const PERCENT_ESCAPE = /%([0-9a-fA-F]{2})/g;

const PARENT_SEGMENT = '..';
const CURRENT_SEGMENT = '.';

/**
 * Percent-decoding rounds to run as a defence-in-depth probe.
 *
 * One round catches `Projects/%2e%2e/x.md`; a second catches the double-encoded
 * form. Beyond that a caller is not attacking this API but some future layer's
 * decoder, and that layer's bug is not this policy's to absorb.
 */
const ENCODED_PROBE_ROUNDS = 2;

/** What normalisation learned about a path, before any policy is applied. */
interface PathAnalysis {
	/** The normalised candidate. Empty when nothing survived. */
	readonly normalized: string;
	/** Rooted: a leading separator, a UNC root, or a drive letter. */
	readonly rooted: boolean;
	/** The input contained a `..` segment. */
	readonly traversal: boolean;
	/** A surviving segment starts with a dot. */
	readonly dotfile: boolean;
	/** Nothing addressable remains, or the input was only whitespace. */
	readonly empty: boolean;
}

/**
 * Decode percent escapes without throwing.
 *
 * `decodeURIComponent` raises `URIError` on a malformed sequence, and this runs
 * on untrusted input, so escapes are resolved byte-wise instead. Multi-byte
 * sequences come out as Latin-1 garbage, which is harmless: the decoded form is
 * only ever a security probe for `..` and root markers, never the returned path.
 */
function percentDecode(input: string): string {
	return input.replace(
		PERCENT_ESCAPE,
		(_match, hex: string): string => String.fromCharCode(Number.parseInt(hex, 16)),
	);
}

/**
 * Normalise, and report what was seen rather than only what is left.
 *
 * This is the single implementation behind both `toPosixPath` and
 * `normalizeVaultPath`; there is no second copy to drift.
 */
function analyse(input: string): PathAnalysis {
	// Collapsing first means `.` and `..` are only ever compared as whole
	// segments, so a filename that merely contains dots is untouched.
	const collapsed = input.replace(SEPARATOR_RUN, '/');
	const rooted = LEADING_SEPARATOR.test(input) || DRIVE_ROOT.test(collapsed);

	const segments: string[] = [];
	let traversal = false;

	for (const segment of collapsed.split('/')) {
		// Empty segments are the leading, repeated, and trailing separators the
		// normal form drops.
		if (segment === '' || segment === CURRENT_SEGMENT) {
			continue;
		}
		if (segment === PARENT_SEGMENT) {
			traversal = true;
			const last = segments[segments.length - 1];
			// Resolve against what is already accumulated. A `..` with nothing to
			// pop is kept rather than dropped, because dropping it would turn an
			// attempt to climb out of the vault into a valid in-vault path.
			if (last !== undefined && last !== PARENT_SEGMENT) {
				segments.pop();
				continue;
			}
		}
		segments.push(segment);
	}

	const normalized = segments.join('/');
	// Denying every dot-prefixed segment, rather than naming `.obsidian`
	// specifically, is a deliberate superset of docs/security.md. A user can
	// rename Obsidian's configuration folder, so a policy that only knew the
	// default name would leave the renamed one open. Obsidian hides dot-prefixed
	// entries from the vault index anyway, so refusing them costs an agent
	// nothing.
	const dotfile = segments.some((segment) => segment.startsWith(CURRENT_SEGMENT));

	return {
		normalized,
		rooted,
		traversal,
		dotfile,
		empty: normalized === '' || input.trim() === '',
	};
}

/**
 * The documented normal form, with no policy applied.
 *
 * Collapse repeated separators, treat a backslash as a separator, resolve `.`
 * and `..` segments, and drop a leading or trailing separator. A `..` that
 * cannot be resolved without leaving the vault is retained so it stays visible.
 *
 * Exported for the search pre-filter and the link graph, which only need the
 * string form of a path. It performs no policy check, so nothing that reaches a
 * vault API may call it in place of `normalizeVaultPath`.
 */
export function toPosixPath(input: string): string {
	return analyse(input).normalized;
}

const EMPTY_SEGMENTS: readonly string[] = Object.freeze([]);

/**
 * The segments of a normalised path.
 *
 * Used by the search pre-filter and the link graph, which reason about paths
 * segment-wise rather than by string prefix.
 */
export function pathSegments(normalized: string): readonly string[] {
	if (normalized === '') {
		return EMPTY_SEGMENTS;
	}
	return Object.freeze(
		normalized.split('/').filter((segment) => segment !== ''),
	);
}

/**
 * Whether `candidate` sits at or beneath `prefix`, compared segment by segment.
 *
 * A string `startsWith` is the wrong test and the classic bug here: it accepts
 * `Projects/Alphabet` for the prefix `Projects/Alpha`, silently returning
 * notes from a folder the caller did not ask about. Segments do not have that
 * failure mode, because `Alphabet` is not `Alpha`.
 *
 * Both arguments are normalised first, so the trailing slash in a documented
 * `path_prefix` such as `"Projects/"` does not defeat the match.
 *
 * An empty prefix is the vault root, and the root contains everything, so it
 * matches every candidate. That is the documented "drop the filters" behaviour.
 * The opposite choice would silently narrow a search to nothing, which is the
 * worse of the two failure modes.
 */
export function isWithinPrefix(candidate: string, prefix: string): boolean {
	const candidateSegments = pathSegments(toPosixPath(candidate));
	const prefixSegments = pathSegments(toPosixPath(prefix));

	if (prefixSegments.length === 0) {
		return true;
	}
	if (prefixSegments.length > candidateSegments.length) {
		return false;
	}
	return prefixSegments.every((segment, index) => candidateSegments[index] === segment);
}

const MESSAGES: Readonly<Record<PathRejectionReason, string>> = {
	not_a_string: 'The path must be a string.',
	absolute:
		'The path must be vault-relative. A leading separator, a drive letter, and a UNC root are all refused.',
	traversal:
		'The path must not contain a ".." segment. Pass the note path as it appears in the vault.',
	dotfile:
		'The path must not contain a dot-prefixed segment. Obsidian configuration and other dotfile directories are not addressable through this API.',
	empty: 'The path must not be empty.',
};

/**
 * Build the one error every rejection path uses.
 *
 * The rejected string is deliberately **not** echoed back. It is caller-
 * controlled, so it may carry host path segments (`/Users/<name>/…`), terminal
 * escape sequences, or bidirectional overrides, and it would be replayed into
 * whichever agent transcript or log the response lands in — while telling the
 * agent nothing it does not already know. The recovery hint instead names the
 * operation and the accepted shape, and `details.reason` carries the machine-
 * readable cause. See docs/security.md, "Error hygiene".
 */
function invalidPath(
	reason: PathRejectionReason,
	encoded: boolean,
	operation: string | undefined,
): ApiError {
	const recovery: RecoveryHint =
		operation === undefined
			? { action: PATH_RECOVERY_ACTION, parameters: { path: PATH_POLICY_EXAMPLE } }
			: {
					action: PATH_RECOVERY_ACTION,
					tool: operation,
					parameters: { path: PATH_POLICY_EXAMPLE },
				};

	return new ApiError('INVALID_PATH', MESSAGES[reason], {
		retryable: false,
		recovery,
		details: {
			reason,
			encoded,
			operation: operation ?? null,
			example: PATH_POLICY_EXAMPLE,
			policy: PATH_POLICY_SUMMARY,
		},
	});
}

/** The first violated rule, in the order docs/security.md states. */
function violation(
	analysis: PathAnalysis,
	encoded: boolean,
): { readonly reason: PathRejectionReason; readonly encoded: boolean } | null {
	if (analysis.rooted) {
		return { reason: 'absolute', encoded };
	}
	if (analysis.traversal) {
		return { reason: 'traversal', encoded };
	}
	if (analysis.dotfile) {
		return { reason: 'dotfile', encoded };
	}
	if (analysis.empty) {
		return { reason: 'empty', encoded };
	}
	return null;
}

/**
 * Validate and normalise one caller-supplied vault path.
 *
 * `input` is `unknown` rather than `string` on purpose: it is filled from a
 * request body and a query string, both of which are untrusted, and this is the
 * boundary where that gets narrowed. Every caller passing a `string` still
 * typechecks unchanged.
 *
 * `operation` is the caller's own operation name, so the recovery hint can
 * point back at the call that has to be retried. It is optional because a
 * caller may not have a name yet; the hint then omits `tool` rather than
 * inventing one.
 *
 * @throws ApiError `INVALID_PATH` on any violation. Never a bare `Error`, never
 * a returned sentinel: a caller cannot forget to check a return value it is not
 * expecting.
 */
export function normalizeVaultPath(input: unknown, operation?: string): string {
	if (typeof input !== 'string') {
		throw invalidPath('not_a_string', false, operation);
	}

	const analysis = analyse(input);
	const direct = violation(analysis, false);
	if (direct !== null) {
		throw invalidPath(direct.reason, direct.encoded, operation);
	}

	// Defence in depth for a decoded-later boundary. A segment that is only a
	// `..` — or a root marker — after percent-decoding is refused here rather
	// than after some downstream layer has decoded it into a real traversal.
	// The returned path stays the caller's own string, because this API never
	// percent-decodes: a note legitimately named `Release%20Plan.md` must not be
	// renamed by the validator.
	let decoded = input;
	for (let round = 0; round < ENCODED_PROBE_ROUNDS; round += 1) {
		const next = percentDecode(decoded);
		if (next === decoded) {
			break;
		}
		decoded = next;
		const hidden = violation(analyse(decoded), true);
		if (hidden !== null) {
			throw invalidPath(hidden.reason, hidden.encoded, operation);
		}
	}

	return analysis.normalized;
}