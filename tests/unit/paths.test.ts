import { describe, expect, it } from 'vitest';

import {
	isWithinPrefix,
	nfcNormalise,
	normalizeVaultPath,
	PATH_RECOVERY_ACTION,
	pathSegments,
	toPosixPath,
	type PathNormaliser,
	type PathRejectionReason,
} from '../../src/core/vault/paths.js';
import { ApiError } from '../../src/types.js';

/**
 * The normal form every test below runs under.
 *
 * The normal form is injected rather than defaulted, so a test is explicit about
 * which one it exercises. These cases pin the POLICY — what is refused and why —
 * and they hold under any normal form, because the policy only reasons about
 * segment count and what a segment starts with. The normal form's own behaviour
 * is a separate question, owned by `nfcNormalise` here and by
 * `src/integrations/obsidian-path.ts` in production, and verified against a real
 * Obsidian by a pending spike rather than assumed here.
 */
const normalise: PathNormaliser = nfcNormalise;

/**
 * Run a call that must be refused, and hand back the `ApiError` so the caller
 * can assert on its shape as well as its code.
 */
function expectRejected(run: () => unknown, expected: PathRejectionReason): ApiError {
	let thrown: unknown;
	try {
		run();
	} catch (error) {
		thrown = error;
	}

	expect(thrown).toBeInstanceOf(ApiError);
	const api = thrown as ApiError;
	expect(api.code).toBe('INVALID_PATH');
	expect(api.retryable).toBe(false);
	expect(api.details?.['reason']).toBe(expected);
	return api;
}

describe('normalizeVaultPath — accepted paths', () => {
	it('accepts a normal nested path unchanged', () => {
		expect(normalizeVaultPath('Projects/Obsidian/Release Plan.md', normalise)).toBe(
			'Projects/Obsidian/Release Plan.md',
		);
	});

	it('accepts a single-segment path at the vault root', () => {
		expect(normalizeVaultPath('Inbox.md', normalise)).toBe('Inbox.md');
	});

	it('accepts an already-composed Unicode filename unchanged', () => {
		// The fixture is NFC as written, so this row cannot tell a correct
		// normaliser from no normaliser at all. That is precisely why the
		// decomposed row below was missing; the two must be asserted separately.
		expect(normalizeVaultPath('メモ/日本語のノート.md', normalise)).toBe('メモ/日本語のノート.md');
		expect(normalizeVaultPath('メモ/日本語のノート.md', normalise)).toBe(
			'メモ/日本語のノート.md'.normalize('NFC'),
		);
	});

	it('normalises a decomposed filename to NFC', () => {
		// macOS stores and lists filenames in NFD, so a caller that read a name
		// from a directory listing sends the decomposed spelling of a note
		// Obsidian indexes in NFC. Passing that through untouched is a
		// NOTE_NOT_FOUND for a file that demonstrably exists.
		expect(normalizeVaultPath('Cafe\u0301/Caf\u00e9 notes.md', normalise)).toBe(
			'Caf\u00e9/Caf\u00e9 notes.md',
		);
	});

	it('converts a non-breaking space to a space', () => {
		expect(normalizeVaultPath('Projects/Release\u00a0Plan.md', normalise)).toBe(
			'Projects/Release Plan.md',
		);
	});

	it('leaves the other Unicode space characters alone', () => {
		// They are legal filename characters that nothing documents as rewritten,
		// so folding them would address a different note than the caller named.
		expect(normalizeVaultPath('Projects/Release\u3000Plan.md', normalise)).toBe(
			'Projects/Release\u3000Plan.md',
		);
	});

	it('collapses repeated slashes and drops the trailing slash', () => {
		expect(normalizeVaultPath('Projects//Alpha///notes.md/', normalise)).toBe('Projects/Alpha/notes.md');
	});

	it('resolves a "." segment away rather than refusing it', () => {
		expect(normalizeVaultPath('Projects/./Alpha/./notes.md', normalise)).toBe('Projects/Alpha/notes.md');
	});

	it('accepts a Windows-style path and rewrites the separators', () => {
		// Refusing this would only teach an agent to double-encode its own paths.
		// The separators are collapsed before any rule runs, so `..\` cannot slip
		// through as a literal filename.
		expect(normalizeVaultPath('Projects\\Alpha\\notes.md', normalise)).toBe('Projects/Alpha/notes.md');
	});

	it('accepts a dot-prefixed *file* name in the middle of a path segment', () => {
		expect(normalizeVaultPath('Projects/v2.0/Release..md', normalise)).toBe('Projects/v2.0/Release..md');
	});

	it('accepts a path with a trailing slash and returns it without one', () => {
		expect(normalizeVaultPath('Projects/Alpha/', normalise)).toBe('Projects/Alpha');
	});
});

describe('normalizeVaultPath — Unicode normalisation', () => {
	/**
	 * Paths whose canonical form differs, so normalisation has work to do.
	 *
	 * Written with escapes rather than literals throughout. A decomposed sequence
	 * in source is invisible, so an editor or a formatter that canonicalises this
	 * file would delete the fixture and leave the test passing for the wrong
	 * reason — which is how the decomposed case went missing in the first place.
	 */
	const CANONICAL: ReadonlyArray<readonly [input: string, expected: string]> = [
		// e-acute as two code points, then as one.
		['Cafe\u0301.md', 'Caf\u00e9.md'],
		// A decomposed folder beside a composed file in one path.
		['Projets/Cafe\u0301/Release Plan.md', 'Projets/Caf\u00e9/Release Plan.md'],
		// Kana voiced with a trailing U+3099 rather than precomposed, so the rule is
		// not Latin-1 specific.
		['\u30ab\u3099/\u30ac\u30ca\u30fc.md', '\u30ac/\u30ac\u30ca\u30fc.md'],
		// Devanagari QA, a canonical composition exclusion, so NFC makes this one
		// *longer* than the caller sent. NFC is not length-preserving in either
		// direction and nothing downstream may assume it is.
		['Notes/\u0958.md', 'Notes/\u0915\u093c.md'],
		// The non-breaking space, alone and alongside a decomposition.
		['Release\u00a0Plan.md', 'Release Plan.md'],
		['Projets/Cafe\u0301/Release\u00a0Plan.md', 'Projets/Caf\u00e9/Release Plan.md'],
	];

	for (const [input, expected] of CANONICAL) {
		it(`normalises ${JSON.stringify(input)} to ${JSON.stringify(expected)}`, () => {
			expect(normalizeVaultPath(input, normalise)).toBe(expected);
		});
	}

	it('leaves an astral-plane character intact as a surrogate pair', () => {
		// An emoji has no canonical decomposition, so a surrogate-pair bug — a
		// regex over code units, or a byte budget counted in UTF-16 — would show up
		// here as a mangled name rather than as a clean miss.
		const path = 'Projects/\u{1F4C1} Roadmap \u{1F525}.md';
		const normalized = normalizeVaultPath(path, normalise);
		expect(normalized).toBe(path);
		expect(normalized.length).toBe(path.length);
	});

	it('collapses the two canonical spellings of one filename', () => {
		// The collision this fix accepts, asserted rather than left in a comment:
		// `Cafe\u0301.md` and `Caf\u00e9.md` are two strings and, on a
		// normalisation-sensitive volume, two files. Telling them apart here could
		// only produce a miss, because the vault index is keyed on one of them.
		expect(normalizeVaultPath('Cafe\u0301.md', normalise)).toBe(normalizeVaultPath('Caf\u00e9.md', normalise));
	});

	it('is idempotent, so a normalised path survives a second pass', () => {
		for (const [input, expected] of CANONICAL) {
			expect(normalizeVaultPath(normalizeVaultPath(input, normalise), normalise)).toBe(
				expected,
			);
		}
	});

	it('never normalises a code point into a separator, a dot, or a percent escape', () => {
		// The whole security argument for running normalisation before the policy
		// is this invariant, so it is checked across all of Unicode rather than
		// asserted in prose. Only three non-ASCII code points reach ASCII at all
		// under NFC — U+037E, U+1FEF, U+212A — and none of them is one the policy
		// reasons about.
		const policyCharacters = /[\\/.%]/;
		const offenders: string[] = [];
		for (let cp = 0x80; cp <= 0x10ffff; cp += 1) {
			if (cp >= 0xd800 && cp <= 0xdfff) {
				continue;
			}
			if (policyCharacters.test(String.fromCodePoint(cp).normalize('NFC'))) {
				offenders.push(cp.toString(16));
			}
		}
		expect(offenders).toEqual([]);
	});

	it('refuses a decomposed path for the same reason its composed form is refused', () => {
		// Normalisation runs first, so a decomposed spelling must not be a way to
		// smuggle a violation past the rules that follow it, nor a way to hide one
		// the composed spelling would have been caught by.
		expectRejected(() => normalizeVaultPath('Cafe\u0301/../Secret.md', normalise), 'traversal');
		expectRejected(() => normalizeVaultPath('Cafe\u0301/..', normalise), 'traversal');
		expectRejected(() => normalizeVaultPath('/Cafe\u0301/Alpha.md', normalise), 'absolute');
		expectRejected(() => normalizeVaultPath('Cafe\u0301/.obsidian/app.json', normalise), 'dotfile');
		expectRejected(() => normalizeVaultPath('Cafe\u0301/.\u002egit/config', normalise), 'dotfile');
		expectRejected(() => normalizeVaultPath('Cafe\u0301/\u002e\u002e/Secret.md', normalise), 'traversal');
		expectRejected(() => normalizeVaultPath('\u00a0\u00a0', normalise), 'empty');
	});

	it('keeps the segment structure of a decomposed path intact', () => {
		// If normalisation could introduce or erase a separator the segment count
		// would move, and a caller-supplied path could name a folder it did not
		// name.
		expect(pathSegments(toPosixPath('Cafe\u0301/\u30ab\u3099/Release\u00a0Plan.md', normalise))).toEqual([
			'Caf\u00e9',
			'\u30ac',
			'Release Plan.md',
		]);
	});

	it('matches a decomposed path against its composed prefix, and the reverse', () => {
		// The search pre-filter and the link graph compare segments, so a note
		// listed in NFC must still match a prefix the caller spelled in NFD.
		expect(isWithinPrefix('Cafe\u0301/Alpha/notes.md', 'Caf\u00e9', normalise)).toBe(true);
		expect(isWithinPrefix('Caf\u00e9/Alpha/notes.md', 'Cafe\u0301', normalise)).toBe(true);
		expect(isWithinPrefix('Caf\u00e9/Alpha/notes.md', 'Caf\u00e9/Alpha', normalise)).toBe(true);
	});
});

describe('normalizeVaultPath — refused paths', () => {
	it('refuses a leading slash as an absolute path', () => {
		expectRejected(() => normalizeVaultPath('/Projects/Alpha.md', normalise), 'absolute');
	});

	it('refuses a Windows drive root as an absolute path', () => {
		expectRejected(() => normalizeVaultPath('C:\\Users\\someone\\Vault\\note.md', normalise), 'absolute');
	});

	it('refuses a UNC root as an absolute path', () => {
		expectRejected(() => normalizeVaultPath('\\\\server\\share\\note.md', normalise), 'absolute');
	});

	it('refuses a path that is only "/"', () => {
		// Rooting wins over emptiness: the caller's mistake is that this is
		// rooted, not merely that it names nothing.
		expectRejected(() => normalizeVaultPath('/', normalise), 'absolute');
	});

	it('refuses ".." as an embedded segment even when it resolves inside the vault', () => {
		expectRejected(() => normalizeVaultPath('Projects/../Secret.md', normalise), 'traversal');
	});

	it('refuses ".." as the final segment', () => {
		expectRejected(() => normalizeVaultPath('Projects/Alpha/..', normalise), 'traversal');
	});

	it('refuses a leading ".." that would climb out of the vault', () => {
		expectRejected(() => normalizeVaultPath('../../etc/passwd', normalise), 'traversal');
	});

	it('refuses a backslash-separated traversal', () => {
		expectRejected(() => normalizeVaultPath('Projects\\..\\..\\Secret.md', normalise), 'traversal');
	});

	it('refuses an embedded .obsidian segment, at the root and nested', () => {
		// Obsidian lets the user rename its configuration folder, so the policy
		// does not special-case `.obsidian` — it refuses every dot-prefixed
		// segment, which covers the renamed case too. See the deny rule in
		// `normalizeVaultPath`.
		expectRejected(
			() => normalizeVaultPath('.obsidian/plugins/multi-agent-mcp/data.json', normalise),
			'dotfile',
		);
		expectRejected(() => normalizeVaultPath('Projects/.obsidian/app.json', normalise), 'dotfile');
	});

	it('refuses an embedded dotfile directory such as .git', () => {
		expectRejected(() => normalizeVaultPath('Projects/.git/config', normalise), 'dotfile');
	});

	it('refuses a dot-prefixed segment in any position', () => {
		expectRejected(() => normalizeVaultPath('.trash/Old.md', normalise), 'dotfile');
	});

	it('refuses an empty string', () => {
		expectRejected(() => normalizeVaultPath('', normalise), 'empty');
	});

	it('refuses a whitespace-only string', () => {
		expectRejected(() => normalizeVaultPath('   ', normalise), 'empty');
	});

	it('refuses a tab-only string', () => {
		expectRejected(() => normalizeVaultPath('\t', normalise), 'empty');
	});

	it('refuses a path of nothing but separators and "."', () => {
		expectRejected(() => normalizeVaultPath('./', normalise), 'empty');
	});

	it('refuses a percent-encoded traversal', () => {
		expectRejected(() => normalizeVaultPath('Projects/%2e%2e/Secret.md', normalise), 'traversal');
	});

	it('refuses an uppercase percent-encoded traversal', () => {
		expectRejected(() => normalizeVaultPath('Projects/%2E%2E/Secret.md', normalise), 'traversal');
	});

	it('refuses a double-encoded traversal', () => {
		expectRejected(() => normalizeVaultPath('Projects/%252e%252e/Secret.md', normalise), 'traversal');
	});

	it('refuses an encoded separator that turns a path absolute', () => {
		expectRejected(() => normalizeVaultPath('%2fetc%2fpasswd', normalise), 'absolute');
	});

	it('refuses an encoded dotfile directory', () => {
		expectRejected(() => normalizeVaultPath('Projects/%2egit/config', normalise), 'dotfile');
	});

	it('refuses a non-string path rather than coercing it', () => {
		expectRejected(() => normalizeVaultPath(undefined, normalise), 'not_a_string');
		expectRejected(() => normalizeVaultPath(null, normalise), 'not_a_string');
		expectRejected(() => normalizeVaultPath(42, normalise), 'not_a_string');
		expectRejected(() => normalizeVaultPath({ path: 'Inbox.md' }, normalise), 'not_a_string');
		expectRejected(() => normalizeVaultPath(['Inbox.md'], normalise), 'not_a_string');
	});

	it('never lets a percent escape rename a legitimate note', () => {
		// The validator must not decode: a note really named `Release%20Plan.md`
		// has to survive the round trip with its name intact.
		expect(normalizeVaultPath('Projects/Release%20Plan.md', normalise)).toBe('Projects/Release%20Plan.md');
	});
});

/**
 * The refusal must survive the normaliser that erases its evidence.
 *
 * `docs/internal/audit-obsidian-api.md` OBS-API-001: production passes Obsidian's own
 * `normalizePath`, which "removes leading and trailing forward and backward
 * slashes". Every test above injects `nfcNormalise`, which does **not** strip them —
 * so `/Projects/Alpha.md` still looked rooted, every refusal test passed, and the
 * published `absolute` reason was unreachable in a real install.
 *
 * These tests close that gap by injecting a normaliser with Obsidian's documented
 * stripping behaviour. Without them the whole file agrees with a wrong policy.
 */
describe('normalizeVaultPath — with a normaliser that strips leading separators', () => {
	/**
	 * Obsidian's documented behaviour, and nothing more: strip leading and trailing
	 * separators, collapse runs. Deliberately *not* copied from `obsidianNormalise`, so
	 * this asserts the documented rule rather than the current implementation of it —
	 * if the plugin guidelines change, this row is what a reader re-checks.
	 */
	const stripsSlashes: PathNormaliser = (input) =>
		nfcNormalise(input.replace(/[\\/]+/g, '/')).replace(/^\/+|\/+$/g, '');

	it('still refuses a leading slash, which normalisation has already removed', () => {
		expectRejected(() => normalizeVaultPath('/Projects/Alpha.md', stripsSlashes), 'absolute');
	});

	it('still refuses a backslash root', () => {
		expectRejected(() => normalizeVaultPath('\\\\Projects\\Alpha.md', stripsSlashes), 'absolute');
	});

	it('still refuses a UNC root, which collapses to a plain-looking path', () => {
		expectRejected(
			() => normalizeVaultPath('\\\\server\\share\\note.md', stripsSlashes),
			'absolute',
		);
	});

	it('still refuses a drive root', () => {
		expectRejected(
			() => normalizeVaultPath('C:\\Users\\someone\\Vault\\note.md', stripsSlashes),
			'absolute',
		);
	});

	it('still accepts the vault-relative path the same normaliser returns', () => {
		// The other half: the check reads the caller's string for the leading separator, and
		// everything else still reads the normalised one, so an ordinary path is unaffected.
		expect(normalizeVaultPath('Projects/Alpha.md', stripsSlashes)).toBe('Projects/Alpha.md');
		expect(normalizeVaultPath('Projects//Alpha.md', stripsSlashes)).toBe('Projects/Alpha.md');
	});
});

describe('normalizeVaultPath — the error itself', () => {
	it('never throws a bare Error or returns a sentinel', () => {
		let thrown: unknown;
		try {
			normalizeVaultPath('../escape.md', normalise);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(Error);
		expect(thrown).toBeInstanceOf(ApiError);
		expect((thrown as ApiError).name).toBe('ApiError');
	});

	it('does not echo the rejected path back into the response', () => {
		const api = expectRejected(
			() => normalizeVaultPath('/Users/someone/Vault/Projects/Alpha.md', normalise),
			'absolute',
		);
		const serialized = JSON.stringify({
			message: api.message,
			recovery: api.recovery,
			details: api.details,
		});
		expect(serialized).not.toContain('someone');
		expect(serialized).not.toContain('/Users/');
		expect(serialized).not.toContain('Alpha.md');
		expect(api.message).not.toContain('someone');
		expect(api.message).not.toMatch(/\n\s+at\s/);
	});

	it('offers a recovery hint naming the operation and the accepted shape', () => {
		const api = expectRejected(
			() => normalizeVaultPath('../escape.md', normalise, 'read_note'),
			'traversal',
		);
		expect(api.recovery?.action).toBe(PATH_RECOVERY_ACTION);
		expect(api.recovery?.tool).toBe('read_note');
		expect(api.recovery?.parameters?.['path']).toBe('Projects/Roadmap.md');
		expect(api.details?.['example']).toBe('Projects/Roadmap.md');
	});

	it('omits tool rather than inventing one when the operation is unknown', () => {
		const api = expectRejected(() => normalizeVaultPath('../escape.md', normalise), 'traversal');
		expect(api.recovery?.action).toBe(PATH_RECOVERY_ACTION);
		expect(api.recovery).not.toHaveProperty('tool');
		expect(api.details?.['operation']).toBeNull();
	});
});

describe('toPosixPath — parity with the documented Obsidian behaviour', () => {
	/**
	 * One entry per documented rule. Each row is a claim about what Obsidian's
	 * `normalizePath` does, pinned here so the two copies cannot drift silently.
	 * An entry proven wrong against a real Obsidian is corrected in the same
	 * commit as `src/core/vault/paths.ts`.
	 *
	 * The Unicode rows rest on the documented "handles non-breaking spaces,
	 * normalizes unicode", which does not name a normalisation *form*. NFC was
	 * chosen on external evidence rather than by preference — see
	 * docs/internal/open-decisions.md, "Path normalisation form". In short: Obsidian's
	 * own vault listing is NFC-normalised even when the underlying filesystem
	 * hands back NFD, and NFC is the form Unicode and the W3C recommend for
	 * anything compared for identity. If that ever changes, these rows move
	 * together with the constant in `paths.ts`.
	 */
	const PARITY: ReadonlyArray<readonly [input: string, expected: string]> = [
		// A plain vault-relative path is returned untouched.
		['Projects/Obsidian/Release Plan.md', 'Projects/Obsidian/Release Plan.md'],
		// Repeated separators collapse to one.
		['Projects//Alpha.md', 'Projects/Alpha.md'],
		['Projects///Alpha.md', 'Projects/Alpha.md'],
		// A leading separator is stripped.
		['/Projects/Alpha.md', 'Projects/Alpha.md'],
		// A trailing separator is dropped.
		['Projects/Alpha.md/', 'Projects/Alpha.md'],
		['Projects/Alpha.md///', 'Projects/Alpha.md'],
		// Nothing but separators normalises to the empty path.
		['/', ''],
		['////', ''],
		['', ''],
		// "." resolves away.
		['.', ''],
		['./', ''],
		['Projects/./Alpha.md', 'Projects/Alpha.md'],
		// ".." resolves against what precedes it.
		['Projects/../Secret.md', 'Secret.md'],
		['Projects/Alpha/../Beta.md', 'Projects/Beta.md'],
		['a/b/..', 'a'],
		// A ".." with nothing to pop is kept, not silently dropped, so an attempt
		// to climb out of the vault cannot become a valid in-vault path.
		['../Secret.md', '../Secret.md'],
		['a/../..', '..'],
		['Projects/../../Secret.md', '../Secret.md'],
		// A backslash is a separator, not a legal filename character.
		['Projects\\Alpha.md', 'Projects/Alpha.md'],
		['Projects\\Alpha\\', 'Projects/Alpha'],
		['Projects\\Alpha/notes.md', 'Projects/Alpha/notes.md'],
		// A drive letter is a separator for normalisation purposes. Rejecting it is
		// the policy's job, not the normaliser's.
		['C:\\Users\\someone\\note.md', 'C:/Users/someone/note.md'],
		// Non-ASCII that no canonical rewrite applies to is never touched.
		['メモ/日本語のノート.md', 'メモ/日本語のノート.md'],
		// "normalizes unicode": a decomposed segment is composed to NFC, because a
		// path differing only by canonical form is the same note and macOS hands
		// callers the decomposed spelling. Escapes, not literals, because a
		// decomposed sequence is invisible in source and an editor that
		// canonicalises this file would delete the fixture.
		['Cafe\u0301/Caf\u00e9 notes.md', 'Caf\u00e9/Caf\u00e9 notes.md'],
		['Projets/Cafe\u0301/Release Plan.md', 'Projets/Caf\u00e9/Release Plan.md'],
		// Kana voiced with a trailing U+3099, so the rule is not Latin-1 specific.
		['\u30ab\u3099/\u30ac\u30ca\u30fc.md', '\u30ac/\u30ac\u30ca\u30fc.md'],
		// Devanagari QA is a canonical composition exclusion, so NFC makes this one
		// longer than the caller sent.
		['Notes/\u0958.md', 'Notes/\u0915\u093c.md'],
		// "handles non-breaking spaces": U+00A0 becomes U+0020.
		['Projects/Release\u00a0Plan.md', 'Projects/Release Plan.md'],
		['Projets/Cafe\u0301/Release\u00a0Plan.md', 'Projets/Caf\u00e9/Release Plan.md'],
		// The other Unicode space characters are legal filename characters that
		// nothing documents as rewritten, so a note named with one stays
		// addressable.
		['Projects/Release\u3000Plan.md', 'Projects/Release\u3000Plan.md'],
		['Projects/Release\u202fPlan.md', 'Projects/Release\u202fPlan.md'],
		// An astral-plane character is a surrogate pair with no canonical
		// decomposition and must survive untouched.
		['Projects/\u{1F4C1} Roadmap \u{1F525}.md', 'Projects/\u{1F4C1} Roadmap \u{1F525}.md'],
	];

	for (const [input, expected] of PARITY) {
		it(`normalises ${JSON.stringify(input)} to ${JSON.stringify(expected)}`, () => {
			expect(toPosixPath(input, normalise)).toBe(expected);
		});
	}

	it('is idempotent, so a validated path survives a second pass unchanged', () => {
		for (const [input, expected] of PARITY) {
			expect(toPosixPath(toPosixPath(input, normalise), normalise)).toBe(expected);
		}
	});
});

describe('pathSegments', () => {
	it('splits a normalised path', () => {
		expect(pathSegments('Projects/Alpha/notes.md')).toEqual(['Projects', 'Alpha', 'notes.md']);
	});

	it('returns an empty list for the vault root', () => {
		expect(pathSegments('')).toEqual([]);
	});

	it('tolerates leading and trailing separators', () => {
		expect(pathSegments('/Projects/Alpha/')).toEqual(['Projects', 'Alpha']);
	});

	it('returns a frozen list, so a cached result cannot be mutated', () => {
		expect(Object.isFrozen(pathSegments('Projects/Alpha'))).toBe(true);
	});
});

describe('isWithinPrefix', () => {
	it('matches a directory against itself', () => {
		expect(isWithinPrefix('Projects', 'Projects', normalise)).toBe(true);
	});

	it('matches a note directly beneath the prefix', () => {
		expect(isWithinPrefix('Projects/Alpha.md', 'Projects', normalise)).toBe(true);
	});

	it('matches a note at any depth beneath the prefix', () => {
		expect(isWithinPrefix('Projects/Alpha/deep/notes.md', 'Projects', normalise)).toBe(true);
	});

	// The case that separates a segment-wise test from a string test. `Alpha` and
	// `Alphabet` are two different folders, and a `startsWith` filter over the
	// prefix `Projects/Alpha` would return every note in `Projects/Alphabet`.
	it('does not match a sibling folder that merely shares a name prefix', () => {
		expect(isWithinPrefix('Projects/Alphabet', 'Projects/Alpha', normalise)).toBe(false);
		expect(isWithinPrefix('Projects/Alphabet/notes.md', 'Projects/Alpha', normalise)).toBe(false);
	});

	it('still matches the prefix directory and everything under it', () => {
		expect(isWithinPrefix('Projects/Alpha', 'Projects/Alpha', normalise)).toBe(true);
		expect(isWithinPrefix('Projects/Alpha/notes.md', 'Projects/Alpha', normalise)).toBe(true);
		expect(isWithinPrefix('Projects/Alpha/deep/notes.md', 'Projects/Alpha', normalise)).toBe(true);
	});

	it('does not match a deeper prefix than the candidate', () => {
		expect(isWithinPrefix('Projects', 'Projects/Alpha', normalise)).toBe(false);
		expect(isWithinPrefix('Projects/Alpha.md', 'Projects/Alpha', normalise)).toBe(false);
	});

	it('does not match a candidate that only differs in an earlier segment', () => {
		expect(isWithinPrefix('Archive/Alpha/notes.md', 'Projects/Alpha', normalise)).toBe(false);
	});

	it('treats a one-segment prefix as containing every folder beneath it', () => {
		// Both of these are inside `Projects`. A filter that dropped
		// `Projects/Alphabet` would silently hide a sibling project, which is
		// worse than returning one extra note an agent can ignore.
		expect(isWithinPrefix('Projects/Alpha', 'Projects', normalise)).toBe(true);
		expect(isWithinPrefix('Projects/Alphabet', 'Projects', normalise)).toBe(true);
	});

	it('matches a root-level note against a root-level prefix', () => {
		expect(isWithinPrefix('Inbox.md', 'Inbox.md', normalise)).toBe(true);
		expect(isWithinPrefix('Inbox/One.md', 'Inbox', normalise)).toBe(true);
		expect(isWithinPrefix('Inbox-archive/One.md', 'Inbox', normalise)).toBe(false);
	});

	it('tolerates the trailing slash in a documented path_prefix', () => {
		expect(isWithinPrefix('Projects/Obsidian/Release Plan.md', 'Projects/', normalise)).toBe(true);
		expect(isWithinPrefix('Projects', 'Projects/', normalise)).toBe(true);
	});

	it('normalises a Windows-style prefix and candidate', () => {
		expect(isWithinPrefix('Projects\\Alpha\\notes.md', 'Projects\\Alpha', normalise)).toBe(true);
	});

	it('treats an empty prefix as the vault root, which contains everything', () => {
		expect(isWithinPrefix('Inbox.md', '', normalise)).toBe(true);
		expect(isWithinPrefix('Projects/Alpha/notes.md', '', normalise)).toBe(true);
		expect(isWithinPrefix('', '', normalise)).toBe(true);
		expect(isWithinPrefix('/', '', normalise)).toBe(true);
	});

	it('never matches a non-empty candidate against an empty candidate', () => {
		expect(isWithinPrefix('', 'Projects', normalise)).toBe(false);
	});
});