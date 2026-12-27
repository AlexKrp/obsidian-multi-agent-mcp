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
 * Exactly the order docs/internal/security.md states: normalise, then reject an absolute
 * path, then `..` traversal, then a dot-prefixed segment, then an empty path.
 * The accepted result is vault-relative and forward-slashed.
 *
 * "Normalise" includes Unicode canonicalisation, and it runs first because every
 * rule below has to be derived from the same string the vault will be asked for.
 * Without it this module passed both spellings of one filename through, and
 * since macOS stores and lists filenames in NFD while the vault indexes them in
 * NFC, that is a `NOTE_NOT_FOUND` for a file that demonstrably exists — the same
 * silent-wrong-answer class the reference project shipped. See
 * `normalizeUnicode` for the placement, the invariant that keeps it from
 * reintroducing a rejected violation, and the collision it deliberately accepts.
 *
 * Two of those rules only coexist because normalisation *records* what it did
 * rather than hiding it. A `..` that resolves inside the vault — `Projects/../x`
 * — is still refused, because a caller-supplied `..` is a path-confusion
 * primitive: whether it is safe depends on how a later resolver treats it, and
 * an agent that emits one has a bug worth surfacing rather than a path worth
 * silently relocating.
 */

import { ApiError, type RecoveryHint } from '../../errors.js';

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

/**
 * U+00A0, and only U+00A0.
 *
 * The guideline names "handles non-breaking spaces" without naming a
 * character, so the set is the one a normaliser demonstrably rewrites: the
 * no-break space, which a human reads as a space and a filesystem stores as a
 * filename character. U+2000–U+200A, U+202F, U+205F, and U+3000 are left alone
 * on purpose — see `normalizeUnicode`.
 */
const NO_BREAK_SPACE = /\u00a0/g;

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
 * Unicode canonicalisation, the first step of the normal form.
 *
 * NFC composes a decomposed sequence, and U+00A0 becomes U+0020. Both come
 * from the same sentence in the Obsidian plugin guidelines: `normalizePath`
 * "handles non-breaking spaces, normalizes unicode".
 *
 * ## Why it runs before any structural rule, not after
 *
 * Everything downstream — `rooted`, `traversal`, `dotfile`, `empty`, and the
 * string handed to `vault.getFileByPath` — is derived from one form of the
 * input. If canonicalisation ran last, the policy would have judged one string
 * while the vault was asked for another, and the gap between them is exactly
 * where a violation would hide. Canonicalising first also makes the result
 * idempotent for free, since NFC is a fixed point and U+0020 is not U+00A0.
 *
 * ## Why it cannot reintroduce a violation the policy rejected
 *
 * NFC never produces an ASCII `/`, `\`, `.`, or `%` from a non-ASCII code
 * point, and it never consumes one either: canonical composition combines a
 * base character with a following mark, and an ASCII character is never either
 * half of a composite that yields ASCII. Checked across all of Unicode in
 * `tests/unit/paths.test.ts` rather than asserted here, because this is the
 * claim the whole placement rests on. So a leading separator stays a leading
 * separator, a `..` segment stays a `..` segment, a dot-prefixed segment keeps
 * its dot, and the segment count cannot move. The no-break space is a
 * same-length substitution of one non-separator character for another, so it
 * moves no boundary either. Normalisation can change *which characters* a
 * segment holds; it cannot change how many segments there are or what any of
 * them begins with — which are the only things these rules look at.
 *
 * ## Why NFC, and why never NFKC
 *
 * The guideline says "normalizes unicode" without naming a form, so the form is a
 * decision with evidence behind it rather than a preference. See
 * docs/internal/open-decisions.md, "Path normalisation form".
 *
 * Obsidian's own vault listing is NFC-normalised even where the filesystem hands
 * back NFD: a 1.13.5 regression had the file watcher compare a raw NFD event name
 * against an NFC-normalised listing, and the affected notes vanished from search and
 * the file explorer. That is this exact mismatch, observed in Obsidian itself, and
 * it is the one this module exists to absorb.
 *
 * NFC rather than NFD because the vault's index is keyed on the composed form, so a
 * lookup has to arrive in that form. NFC rather than NFKC because UAX #15 and the
 * W3C Character Model both warn that NFKC must not be applied blindly to arbitrary
 * text: it erases distinctions that are real in a filename, folding `①` to `1`,
 * the `ﬁ` ligature to `fi`, and halfwidth katakana to fullwidth. A path policy
 * that rewrites a caller's note names is not normalising, it is corrupting.
 *
 * Why converting U+00A0 is safe here
 *
 * It is a same-length substitution of a space-like character for a space, inside
 * a segment. It creates no separator, so it cannot split a segment or join two,
 * and a note named `Café` cannot become `.café` or `../café` because `.` is
 * untouched. The one thing it does do is that a caller naming a path with a
 * literal U+00A0 gets the path with a real space — a *different address* when a
 * note happens to carry a no-break space in its name. That is accepted, for two
 * reasons. The substitution is visible rather than silent: this function returns
 * the canonical string rather than the caller's, so a caller can compare the two
 * and see the rewrite happened. And refusing it instead would make a note with a
 * no-break space in its name unreachable, which is a worse failure than
 * addressing a note the caller probably meant.
 *
 * The other Unicode spaces — U+2000–U+200A, U+202F, U+205F, U+3000 — are legal
 * filename characters and are *not* rewritten. A human reads them as spaces, but
 * a filesystem does not, and nothing documents Obsidian folding them. Rewriting
 * them here would invent a divergence from the very normaliser this file is
 * pinned to, and would break a note that legitimately carries one.
 *
 * ## The collision this accepts
 *
 * NFC is not injective: `Café.md` and `Café.md` are two distinct strings and,
 * on a filesystem that does not fold them, two distinct files — and this
 * normaliser can no longer tell them apart. That is deliberate. The vault's own
 * index is keyed on one of those strings, so a path policy that preserved the
 * distinction could only ever return a miss for the other spelling; collapsing
 * them is what lets the note be found at all. On a filesystem that normalises,
 * the two spellings are already one file and there is nothing to lose. Stated
 * rather than hidden: a vault holding both spellings has one note this API
 * cannot address unambiguously, and that note is unreachable either way.
 *
 * NFC is also not length-preserving. It shortens `Cafe` + U+0301 to `Café`
 * and lengthens U+0958, a canonical composition exclusion, to U+0915 + U+093C.
 * Nothing downstream may assume the returned path is as long as the input.
 */
function normalizeUnicode(input: string): string {
	return input.normalize('NFC').replace(NO_BREAK_SPACE, ' ');
}

/**
 * The normal form, delegated.
 *
 * Obsidian owns this question and we do not. `normalizePath` is a closed-source
 * function whose behaviour `obsidian.d.ts` does not document, so every rule
 * written here is a prediction about it — and a security policy should not rest
 * on a prediction. The port exists so the prediction is made once, in one place,
 * and can be replaced by the real thing when it is verified.
 *
 * `src/integrations/` supplies the implementation backed by Obsidian's own
 * function. This module's own NFC normaliser is the default, and a probe against a
 * disposable vault on Obsidian 1.13.7 has now **confirmed** it: the file index is
 * entirely NFC and writes normalise to it, so the two implementations agree. See
 * docs/internal/open-decisions.md, "Path normalisation form", "Path normalisation port", and
 * "Provisional and verified".
 *
 * The probe also found the fact that makes this boundary load-bearing rather than
 * ceremonial: **Obsidian normalises on write but not on read.** A decomposed spelling
 * passed to `getFileByPath` returns null while the composed spelling resolves. So a
 * caller can supply a path in a form the vault would never store, and this normal
 * form is the only thing standing between that and a silent miss.
 *
 * The probe confirmed that `..` is neither resolved nor rejected by the vault — it
 * simply does not resolve — so the traversal check below is the only thing rejecting
 * it. That is why the policy stays here and is never delegated.
 *
 * ## What is deliberately NOT delegated
 *
 * The normal form is Obsidian's. The POLICY is ours and never leaves this file:
 * rejecting `..`, rejecting a dot-prefixed segment, rejecting an absolute path,
 * rejecting an empty one. Obsidian has no opinion about whether a caller-supplied
 * traversal segment is acceptable, and delegating that judgement would hand a
 * security decision to a third party that never agreed to make it.
 */
export type PathNormaliser = (raw: string) => string;

/**
 * The default normal form, used until Obsidian's is verified against a real vault.
 *
 * NFC plus U+00A0, on the evidence recorded in docs/internal/open-decisions.md. It is
 * exported rather than kept private because tests inject it explicitly, and
 * because a future service that composes a policy needs to be able to name it.
 */
export const nfcNormalise: PathNormaliser = normalizeUnicode;

/**
 * Normalise, and report what was seen rather than only what is left.
 *
 * `normalise` is the delegated normal form, so every rule below and the returned
 * path are derived from the same string the vault will be asked for. Deriving them
 * from one string is what makes the analysis trustworthy: if the policy judged a
 * different string than the one returned, a violation could hide in the gap.
 */
function analyse(rawInput: string, normalise: PathNormaliser): PathAnalysis {
	const input = normalise(rawInput);

	// Collapsing first means `.` and `..` are only ever compared as whole
	// segments, so a filename that merely contains dots is untouched.
	const collapsed = input.replace(SEPARATOR_RUN, '/');
	// **`rawInput`, not `input`, for the leading separator.** Obsidian's `normalizePath`
	// "removes leading and trailing forward and backward slashes", so testing the
	// normalised string could never see one: `/Projects/Alpha.md` is already
	// `Projects/Alpha.md` by the time it is tested, `rooted` comes out false, and the
	// published `absolute` refusal is unreachable in production — the caller gets a
	// relocated vault-relative path instead. A UNC root collapses the same way.
	//
	// The drive letter is tested on `collapsed` because normalisation does not alter it.
	// Both checks read the string the caller actually sent, which is the only place the
	// evidence still exists; everything below reads `input`, so the policy and the returned
	// path still agree about which vault-relative path was meant. See
	// `docs/internal/audit-obsidian-api.md` OBS-API-001.
	const rooted = LEADING_SEPARATOR.test(rawInput) || DRIVE_ROOT.test(collapsed);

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
	// specifically, is a deliberate superset of docs/internal/security.md. A user can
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
 *
 * `normalise` is required rather than defaulted. A caller here is comparing
 * against `TFile.path`, which is whatever form Obsidian settled on, so defaulting
 * would let a caller silently compare in a different form from the vault and get
 * a systematically wrong answer instead of a compile error.
 */
export function toPosixPath(input: string, normalise: PathNormaliser): string {
	return analyse(input, normalise).normalized;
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
 *
 * Both sides go through the SAME `normalise`, because both are compared against
 * `TFile.path`. If the caller's prefix and the vault's paths were put in
 * different forms, a decomposed prefix would silently match nothing — the exact
 * class of wrong answer that is invisible on screen.
 */
export function isWithinPrefix(
	candidate: string,
	prefix: string,
	normalise: PathNormaliser,
): boolean {
	const candidateSegments = pathSegments(toPosixPath(candidate, normalise));
	const prefixSegments = pathSegments(toPosixPath(prefix, normalise));

	if (prefixSegments.length === 0) {
		return true;
	}
	if (prefixSegments.length > candidateSegments.length) {
		return false;
	}
	return prefixSegments.every((segment, index) => candidateSegments[index] === segment);
}

/**
 * Whether a path is in a folder, `''` being the vault. Letter case is ignored, because on most
 * computers `templates/A.md` and `Templates/A.md` are one file.
 */
export function isInside(folder: string, path: string): boolean {
	const plain = (text: string): string => text.normalize('NFC').toLowerCase();
	return folder === '' || plain(path).startsWith(`${plain(folder)}/`);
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
 * readable cause. See docs/internal/security.md, "Error hygiene".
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

/** The first violated rule, in the order docs/internal/security.md states. */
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
 * `normalise` is the delegated normal form. It is REQUIRED, not defaulted, so
 * that the normal form in force is visible at every call site and TypeScript
 * refuses a caller who has not decided which one they mean. That matters most
 * once `src/integrations/` supplies Obsidian's own function: a caller silently
 * defaulting to the NFC fallback next to a vault indexed in some other form
 * would produce a wrong answer rather than a build failure.
 *
 * @throws ApiError `INVALID_PATH` on any violation. Never a bare `Error`, never
 * a returned sentinel: a caller cannot forget to check a return value it is not
 * expecting.
 */
export function normalizeVaultPath(
	input: unknown,
	normalise: PathNormaliser,
	operation?: string,
): string {
	if (typeof input !== 'string') {
		throw invalidPath('not_a_string', false, operation);
	}

	const analysis = analyse(input, normalise);
	const direct = violation(analysis, false);
	if (direct !== null) {
		throw invalidPath(direct.reason, direct.encoded, operation);
	}

	// Defence in depth for a decoded-later boundary. A segment that is only a
	// `..` — or a root marker — after percent-decoding is refused here rather
	// than after some downstream layer has decoded it into a real traversal.
	// The returned path stays the caller's own string, because this API never
	// percent-decodes: a note legitimately named `Release%20Plan.md` must not be
	// renamed by the validator. The probe is analysed through the same
	// `normalise`, so a violation cannot hide in the difference between forms.
	let decoded = input;
	for (let round = 0; round < ENCODED_PROBE_ROUNDS; round += 1) {
		const next = percentDecode(decoded);
		if (next === decoded) {
			break;
		}
		decoded = next;
		const hidden = violation(analyse(decoded, normalise), true);
		if (hidden !== null) {
			throw invalidPath(hidden.reason, hidden.encoded, operation);
		}
	}

	return analysis.normalized;
}

/** Most characters of a file name to search for. Longer than file systems allow a name to be. */
export const MAX_NAME_CHARS = 256;

/** The refusal for a note that is not there. Its hint can be followed as it is, and finds a note that was moved. */
export function noteNotFound(path: string): ApiError {
	const name = path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/i, '') || path;
	return new ApiError('NOTE_NOT_FOUND', `The vault holds no note at ${path}.`, {
		retryable: false,
		recovery: { action: 'search_metadata', tool: 'search_metadata', parameters: { name: name.slice(0, MAX_NAME_CHARS) } },
		details: { path },
	});
}
