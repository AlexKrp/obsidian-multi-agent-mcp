import { describe, expect, it } from 'vitest';

import {
	isWithinPrefix,
	normalizeVaultPath,
	PATH_RECOVERY_ACTION,
	pathSegments,
	toPosixPath,
	type PathRejectionReason,
} from '../../src/core/vault/paths.js';
import { ApiError } from '../../src/types.js';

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
		expect(normalizeVaultPath('Projects/Obsidian/Release Plan.md')).toBe(
			'Projects/Obsidian/Release Plan.md',
		);
	});

	it('accepts a single-segment path at the vault root', () => {
		expect(normalizeVaultPath('Inbox.md')).toBe('Inbox.md');
	});

	it('accepts a Unicode filename untouched', () => {
		expect(normalizeVaultPath('メモ/日本語のノート.md')).toBe('メモ/日本語のノート.md');
	});

	it('collapses repeated slashes and drops the trailing slash', () => {
		expect(normalizeVaultPath('Projects//Alpha///notes.md/')).toBe('Projects/Alpha/notes.md');
	});

	it('resolves a "." segment away rather than refusing it', () => {
		expect(normalizeVaultPath('Projects/./Alpha/./notes.md')).toBe('Projects/Alpha/notes.md');
	});

	it('accepts a Windows-style path and rewrites the separators', () => {
		// Refusing this would only teach an agent to double-encode its own paths.
		// The separators are collapsed before any rule runs, so `..\` cannot slip
		// through as a literal filename.
		expect(normalizeVaultPath('Projects\\Alpha\\notes.md')).toBe('Projects/Alpha/notes.md');
	});

	it('accepts a dot-prefixed *file* name in the middle of a path segment', () => {
		expect(normalizeVaultPath('Projects/v2.0/Release..md')).toBe('Projects/v2.0/Release..md');
	});

	it('accepts a path with a trailing slash and returns it without one', () => {
		expect(normalizeVaultPath('Projects/Alpha/')).toBe('Projects/Alpha');
	});
});

describe('normalizeVaultPath — refused paths', () => {
	it('refuses a leading slash as an absolute path', () => {
		expectRejected(() => normalizeVaultPath('/Projects/Alpha.md'), 'absolute');
	});

	it('refuses a Windows drive root as an absolute path', () => {
		expectRejected(() => normalizeVaultPath('C:\\Users\\someone\\Vault\\note.md'), 'absolute');
	});

	it('refuses a UNC root as an absolute path', () => {
		expectRejected(() => normalizeVaultPath('\\\\server\\share\\note.md'), 'absolute');
	});

	it('refuses a path that is only "/"', () => {
		// Rooting wins over emptiness: the caller's mistake is that this is
		// rooted, not merely that it names nothing.
		expectRejected(() => normalizeVaultPath('/'), 'absolute');
	});

	it('refuses ".." as an embedded segment even when it resolves inside the vault', () => {
		expectRejected(() => normalizeVaultPath('Projects/../Secret.md'), 'traversal');
	});

	it('refuses ".." as the final segment', () => {
		expectRejected(() => normalizeVaultPath('Projects/Alpha/..'), 'traversal');
	});

	it('refuses a leading ".." that would climb out of the vault', () => {
		expectRejected(() => normalizeVaultPath('../../etc/passwd'), 'traversal');
	});

	it('refuses a backslash-separated traversal', () => {
		expectRejected(() => normalizeVaultPath('Projects\\..\\..\\Secret.md'), 'traversal');
	});

	it('refuses an embedded .obsidian segment, at the root and nested', () => {
		// Obsidian lets the user rename its configuration folder, so the policy
		// does not special-case `.obsidian` — it refuses every dot-prefixed
		// segment, which covers the renamed case too. See the deny rule in
		// `normalizeVaultPath`.
		expectRejected(
			() => normalizeVaultPath('.obsidian/plugins/agentic-obsidian-api/data.json'),
			'dotfile',
		);
		expectRejected(() => normalizeVaultPath('Projects/.obsidian/app.json'), 'dotfile');
	});

	it('refuses an embedded dotfile directory such as .git', () => {
		expectRejected(() => normalizeVaultPath('Projects/.git/config'), 'dotfile');
	});

	it('refuses a dot-prefixed segment in any position', () => {
		expectRejected(() => normalizeVaultPath('.trash/Old.md'), 'dotfile');
	});

	it('refuses an empty string', () => {
		expectRejected(() => normalizeVaultPath(''), 'empty');
	});

	it('refuses a whitespace-only string', () => {
		expectRejected(() => normalizeVaultPath('   '), 'empty');
	});

	it('refuses a tab-only string', () => {
		expectRejected(() => normalizeVaultPath('\t'), 'empty');
	});

	it('refuses a path of nothing but separators and "."', () => {
		expectRejected(() => normalizeVaultPath('./'), 'empty');
	});

	it('refuses a percent-encoded traversal', () => {
		expectRejected(() => normalizeVaultPath('Projects/%2e%2e/Secret.md'), 'traversal');
	});

	it('refuses an uppercase percent-encoded traversal', () => {
		expectRejected(() => normalizeVaultPath('Projects/%2E%2E/Secret.md'), 'traversal');
	});

	it('refuses a double-encoded traversal', () => {
		expectRejected(() => normalizeVaultPath('Projects/%252e%252e/Secret.md'), 'traversal');
	});

	it('refuses an encoded separator that turns a path absolute', () => {
		expectRejected(() => normalizeVaultPath('%2fetc%2fpasswd'), 'absolute');
	});

	it('refuses an encoded dotfile directory', () => {
		expectRejected(() => normalizeVaultPath('Projects/%2egit/config'), 'dotfile');
	});

	it('refuses a non-string path rather than coercing it', () => {
		expectRejected(() => normalizeVaultPath(undefined), 'not_a_string');
		expectRejected(() => normalizeVaultPath(null), 'not_a_string');
		expectRejected(() => normalizeVaultPath(42), 'not_a_string');
		expectRejected(() => normalizeVaultPath({ path: 'Inbox.md' }), 'not_a_string');
		expectRejected(() => normalizeVaultPath(['Inbox.md']), 'not_a_string');
	});

	it('never lets a percent escape rename a legitimate note', () => {
		// The validator must not decode: a note really named `Release%20Plan.md`
		// has to survive the round trip with its name intact.
		expect(normalizeVaultPath('Projects/Release%20Plan.md')).toBe('Projects/Release%20Plan.md');
	});
});

describe('normalizeVaultPath — the error itself', () => {
	it('never throws a bare Error or returns a sentinel', () => {
		let thrown: unknown;
		try {
			normalizeVaultPath('../escape.md');
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(Error);
		expect(thrown).toBeInstanceOf(ApiError);
		expect((thrown as ApiError).name).toBe('ApiError');
	});

	it('does not echo the rejected path back into the response', () => {
		const api = expectRejected(
			() => normalizeVaultPath('/Users/someone/Vault/Projects/Alpha.md'),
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
			() => normalizeVaultPath('../escape.md', 'read_note'),
			'traversal',
		);
		expect(api.recovery?.action).toBe(PATH_RECOVERY_ACTION);
		expect(api.recovery?.tool).toBe('read_note');
		expect(api.recovery?.parameters?.['path']).toBe('Projects/Roadmap.md');
		expect(api.details?.['example']).toBe('Projects/Roadmap.md');
	});

	it('omits tool rather than inventing one when the operation is unknown', () => {
		const api = expectRejected(() => normalizeVaultPath('../escape.md'), 'traversal');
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
		// Non-ASCII is never rewritten.
		['メモ/日本語のノート.md', 'メモ/日本語のノート.md'],
	];

	for (const [input, expected] of PARITY) {
		it(`normalises ${JSON.stringify(input)} to ${JSON.stringify(expected)}`, () => {
			expect(toPosixPath(input)).toBe(expected);
		});
	}

	it('is idempotent, so a validated path survives a second pass unchanged', () => {
		for (const [input, expected] of PARITY) {
			expect(toPosixPath(toPosixPath(input))).toBe(expected);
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
		expect(isWithinPrefix('Projects', 'Projects')).toBe(true);
	});

	it('matches a note directly beneath the prefix', () => {
		expect(isWithinPrefix('Projects/Alpha.md', 'Projects')).toBe(true);
	});

	it('matches a note at any depth beneath the prefix', () => {
		expect(isWithinPrefix('Projects/Alpha/deep/notes.md', 'Projects')).toBe(true);
	});

	// The case that separates a segment-wise test from a string test. `Alpha` and
	// `Alphabet` are two different folders, and a `startsWith` filter over the
	// prefix `Projects/Alpha` would return every note in `Projects/Alphabet`.
	it('does not match a sibling folder that merely shares a name prefix', () => {
		expect(isWithinPrefix('Projects/Alphabet', 'Projects/Alpha')).toBe(false);
		expect(isWithinPrefix('Projects/Alphabet/notes.md', 'Projects/Alpha')).toBe(false);
	});

	it('still matches the prefix directory and everything under it', () => {
		expect(isWithinPrefix('Projects/Alpha', 'Projects/Alpha')).toBe(true);
		expect(isWithinPrefix('Projects/Alpha/notes.md', 'Projects/Alpha')).toBe(true);
		expect(isWithinPrefix('Projects/Alpha/deep/notes.md', 'Projects/Alpha')).toBe(true);
	});

	it('does not match a deeper prefix than the candidate', () => {
		expect(isWithinPrefix('Projects', 'Projects/Alpha')).toBe(false);
		expect(isWithinPrefix('Projects/Alpha.md', 'Projects/Alpha')).toBe(false);
	});

	it('does not match a candidate that only differs in an earlier segment', () => {
		expect(isWithinPrefix('Archive/Alpha/notes.md', 'Projects/Alpha')).toBe(false);
	});

	it('treats a one-segment prefix as containing every folder beneath it', () => {
		// Both of these are inside `Projects`. A filter that dropped
		// `Projects/Alphabet` would silently hide a sibling project, which is
		// worse than returning one extra note an agent can ignore.
		expect(isWithinPrefix('Projects/Alpha', 'Projects')).toBe(true);
		expect(isWithinPrefix('Projects/Alphabet', 'Projects')).toBe(true);
	});

	it('matches a root-level note against a root-level prefix', () => {
		expect(isWithinPrefix('Inbox.md', 'Inbox.md')).toBe(true);
		expect(isWithinPrefix('Inbox/One.md', 'Inbox')).toBe(true);
		expect(isWithinPrefix('Inbox-archive/One.md', 'Inbox')).toBe(false);
	});

	it('tolerates the trailing slash in a documented path_prefix', () => {
		expect(isWithinPrefix('Projects/Obsidian/Release Plan.md', 'Projects/')).toBe(true);
		expect(isWithinPrefix('Projects', 'Projects/')).toBe(true);
	});

	it('normalises a Windows-style prefix and candidate', () => {
		expect(isWithinPrefix('Projects\\Alpha\\notes.md', 'Projects\\Alpha')).toBe(true);
	});

	it('treats an empty prefix as the vault root, which contains everything', () => {
		expect(isWithinPrefix('Inbox.md', '')).toBe(true);
		expect(isWithinPrefix('Projects/Alpha/notes.md', '')).toBe(true);
		expect(isWithinPrefix('', '')).toBe(true);
		expect(isWithinPrefix('/', '')).toBe(true);
	});

	it('never matches a non-empty candidate against an empty candidate', () => {
		expect(isWithinPrefix('', 'Projects')).toBe(false);
	});
});