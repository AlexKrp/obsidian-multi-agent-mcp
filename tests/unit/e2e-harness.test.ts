import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

/**
 * The safety policy in `scripts/e2e-env.sh`, asserted rather than trusted.
 *
 * These run the real script rather than reimplementing its rules, because the
 * failure mode is a disagreement between what the guard says and what it does. A
 * copy of the logic in TypeScript would pass while the shell guard rotted.
 *
 * The guard is what makes these probes safe to hand to an agent, so it is held to
 * the same standard as the plugin: a policy nobody tested is a policy that decays.
 */

const REPO = resolve(import.meta.dirname, '..', '..');
const ENV_SCRIPT = join(REPO, 'scripts', 'e2e-env.sh');
const RESET_SCRIPT = join(REPO, 'scripts', 'e2e-reset.sh');
const LOAD_SCRIPT = join(REPO, 'scripts', 'e2e-load.sh');

/**
 * Obsidian's default configuration directory.
 *
 * Named once because it appears throughout, and because the lint rule that flags a
 * hardcoded `.obsidian` is right about the plugin and irrelevant here: the harness
 * provisions a throwaway vault on disk and never asks Obsidian where its config
 * lives, so `Vault#configDir` does not exist to be consulted.
 */
const CONFIG_DIR = '.obsidian';

/**
 * Read a JSON file as a record of unknown values.
 *
 * `JSON.parse` is typed `any`, and indexing an `any` silently disables the strict
 * checks this project runs. Every parse here goes through this helper so the
 * assertions stay typed and a renamed field fails the test rather than reading
 * `undefined` and passing by accident.
 */
function readJson(path: string): Record<string, unknown> {
	return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

const scratchDirs: string[] = [];

function scratch(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), `e2e-guard-${prefix}-`));
	scratchDirs.push(dir);
	return dir;
}

afterAll(() => {
	for (const dir of scratchDirs) {
		rmSync(dir, { recursive: true, force: true });
	}
});

interface GuardResult {
	status: number;
	stdout: string;
	stderr: string;
}

/**
 * Source the shared env with a chosen vault and report how it refused.
 *
 * E2E_VAULT is passed through the environment because that is the only seam the
 * scripts expose, so this also proves the override works.
 */
function guard(vault: string, script = ENV_SCRIPT, extraEnv: Record<string, string> = {}): GuardResult {
	try {
		const stdout = execFileSync('sh', [script], {
			env: { ...process.env, E2E_VAULT: vault, ...extraEnv },
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		return { status: 0, stdout, stderr: '' };
	} catch (error) {
		const failure = error as { status?: number; stdout?: string; stderr?: string };
		return {
			status: failure.status ?? -1,
			stdout: failure.stdout ?? '',
			stderr: failure.stderr ?? '',
		};
	}
}

describe('the vault guard refuses an unsafe target', () => {
	it('refuses anything under a vault/ directory', () => {
		const result = guard('/Users/someone/workspace/vault/Real Notes');
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain('refusing to run');
		expect(result.stderr).toContain('vault/');
	});

	it('refuses a vault/ subdirectory as readily as the directory itself', () => {
		const result = guard('/Users/someone/workspace/vault/test-vault');
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain('refusing to run');
	});

	it('refuses a vault whose name does not contain "test"', () => {
		// The name check is the backstop. A path with no "vault" segment can still
		// be somebody's real notes, and an agent picking the target will not know.
		const vault = join(scratch('unnamed'), 'Personal');
		mkdirSync(vault);
		const result = guard(vault);
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("does not contain 'test'");
	});

	it('refuses a live-vault-shaped path even when the link does not resolve', () => {
		// The workspace reaches the live vault through a symlink that has been
		// observed broken. Resolving first would report "does not exist" and hide
		// the fact that the target was never safe.
		const result = guard('/Users/someone/workspace/vault/Obsidian');
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain('refusing to run');
		expect(result.stderr).not.toContain('does not exist');
	});

	it('stops the load test before it can write 2,000 notes into a live vault', () => {
		const result = guard('/Users/someone/workspace/vault/Real Notes', LOAD_SCRIPT);
		expect(result.status).toBe(77);
		expect(result.stderr).toContain('refusing to run');
	});

	it('names the path it refused, so the failure is actionable', () => {
		const result = guard('/Users/someone/workspace/vault/Real Notes');
		expect(result.stderr).toContain('/Users/someone/workspace/vault/Real Notes');
	});

	it('distinguishes a refusal from a missing directory', () => {
		const missing = guard(join(tmpdir(), 'e2e-not-here-at-all', 'test-vault'));
		expect(missing.status).not.toBe(0);
		expect(missing.stderr).toContain('does not exist');
		expect(missing.stderr).not.toContain('refusing to run');
	});
});

describe('the vault guard accepts a disposable target', () => {
	it('accepts a directory named for testing', () => {
		const vault = join(scratch('ok'), 'test-vault');
		mkdirSync(vault);
		// Sourcing the env with a safe vault must not exit; the script has no other
		// work to do, so reaching the end is the assertion.
		const result = guard(vault);
		expect(result.stderr).not.toContain('refusing to run');
		expect(result.status).not.toBe(77);
	});

	it('accepts a test name in any case', () => {
		const vault = join(scratch('case'), 'TEST-VAULT');
		mkdirSync(vault);
		const result = guard(vault);
		expect(result.stderr).not.toContain('refusing to run');
	});

	it('accepts a disposable vault whose path contains no vault/ segment', () => {
		const vault = join(scratch('nested'), 'scratch', 'my-test-vault');
		mkdirSync(vault, { recursive: true });
		const result = guard(vault);
		expect(result.stderr).not.toContain('refusing to run');
	});
});

// The harness drives the macOS app, and its scripts need the `sh` of macOS.
describe.skipIf(process.platform !== 'darwin')('e2e-reset restores the vault and reports what it removed', () => {
	/** A vault with a seed file plus debris a previous probe would have left. */
	function vaultWithDebris(): string {
		const vault = join(scratch('reset'), 'test-vault');
		mkdirSync(vault, { recursive: true });
		writeFileSync(join(vault, 'probe-output.md'), '# left behind by a probe\n');
		mkdirSync(join(vault, CONFIG_DIR), { recursive: true });
		writeFileSync(join(vault, CONFIG_DIR, 'community-plugins.json'), '["stale-plugin"]');
		return vault;
	}

	/** A vault with no .obsidian at all, which is how a reset meets a virgin vault. */
	function virginVault(): string {
		const vault = join(scratch('virgin'), 'test-vault');
		mkdirSync(vault, { recursive: true });
		return vault;
	}

	function reset(vault: string): GuardResult {
		return guard(vault, RESET_SCRIPT);
	}

	it('removes content a previous probe wrote', () => {
		const vault = vaultWithDebris();
		const result = reset(vault);
		expect(result.status).toBe(0);
		expect(() => readFileSync(join(vault, 'probe-output.md'))).toThrow();
	});

	it('reports each removed path rather than only a count', () => {
		// "What did this leave behind" is answerable only if the paths are named.
		const vault = vaultWithDebris();
		const result = reset(vault);
		expect(result.stdout).toContain('removed probe-output.md');
	});

	it('removes the Obsidian trash, which a delete probe fills', () => {
		// Only meaningful because reset pins trashOption=local. At Obsidian's
		// "system" default a delete lands in the Finder trash, outside the vault,
		// where this removal could never reach it.
		const vault = vaultWithDebris();
		mkdirSync(join(vault, '.trash'), { recursive: true });
		writeFileSync(join(vault, '.trash', 'Alpha Note.md'), 'deleted\n');
		const result = reset(vault);
		expect(result.status).toBe(0);
		expect(() => readFileSync(join(vault, '.trash', 'Alpha Note.md'))).toThrow();
	});

	it('keeps a UI delete inside the vault instead of the system trash', () => {
		// Obsidian defaults trashOption to "system", so a delete through the UI moves
		// the note to the macOS Finder trash, where reset cannot account for it and
		// the user's own trash accumulates probe debris.
		//
		// The CLI's `delete` bypasses this by hardcoding the system flag, so it is
		// covered by the isolated $HOME instead — see the note in e2e-env.sh.
		const vault = vaultWithDebris();
		reset(vault);
		const config = readJson(join(vault, CONFIG_DIR, 'app.json'));
		expect(config['trashOption']).toBe('local');
	});

	it('disables the delete confirmation, which would block a probe on a modal', () => {
		const vault = vaultWithDebris();
		reset(vault);
		const config = readJson(join(vault, CONFIG_DIR, 'app.json'));
		expect(config['promptDelete']).toBe(false);
	});

	it('preserves unrelated vault settings rather than replacing the file', () => {
		const vault = vaultWithDebris();
		writeFileSync(
			join(vault, CONFIG_DIR, 'app.json'),
			JSON.stringify({ alwaysUpdateLinks: true }),
		);
		reset(vault);
		const config = readJson(join(vault, CONFIG_DIR, 'app.json'));
		expect(config['alwaysUpdateLinks']).toBe(true);
		expect(config['trashOption']).toBe('local');
	});

	it('replaces a corrupt vault config instead of failing or merging garbage', () => {
		const vault = vaultWithDebris();
		writeFileSync(join(vault, CONFIG_DIR, 'app.json'), '{ not json');
		expect(reset(vault).status).toBe(0);
		const config = readJson(join(vault, CONFIG_DIR, 'app.json'));
		expect(config['trashOption']).toBe('local');
	});

	it('seeds the vault from the repository fixture', () => {
		const vault = vaultWithDebris();
		expect(reset(vault).status).toBe(0);
		expect(readFileSync(join(vault, 'Alpha Note.md'), 'utf8')).toContain('# Alpha Note');
		expect(readFileSync(join(vault, 'Notes', 'Nested.md'), 'utf8')).toContain('# Nested');
	});

	it('restores plugin enablement so an interrupted install cannot persist', () => {
		const vault = vaultWithDebris();
		reset(vault);
		const enabled = readJson(join(vault, CONFIG_DIR, 'community-plugins.json'));
		expect(enabled).toEqual(['multi-agent-mcp']);
	});

	it('records the Obsidian version, because a probe answer is version-dependent', () => {
		// The 1.13.5 NFD regression is why: the same question answers differently
		// either side of that build, so an answer without a version is not a floor.
		const vault = vaultWithDebris();
		reset(vault);
		const marker = readJson(join(vault, CONFIG_DIR, 'e2e-environment.json'));
		expect(marker['obsidian_app_version']).toBeTypeOf('string');
		expect(marker['obsidian_installer_version']).toBeTypeOf('string');
		expect(marker['plugin_id']).toBe('multi-agent-mcp');
		expect(marker['plugin_version']).toBeTypeOf('string');
		expect(marker['recorded_at']).toBeTypeOf('number');
	});

	it(
		'is idempotent, so a second reset reports the same vault',
		// Two full resets. Each spawns interpreters and touches the filesystem, so
		// the default 5s budget is not enough for this one assertion.
		() => {
			// Re-runnable is the whole point: a probe must not be able to decide whether
			// the next probe can run.
			const vault = vaultWithDebris();
			expect(reset(vault).status).toBe(0);
			const first = readFileSync(join(vault, 'Alpha Note.md'), 'utf8');
			expect(reset(vault).status).toBe(0);
			expect(readFileSync(join(vault, 'Alpha Note.md'), 'utf8')).toBe(first);
		},
		30_000,
	);

	it('refuses to reset an unsafe vault', () => {
		const result = reset('/Users/someone/workspace/vault/Real Notes');
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain('refusing to run');
	});

	it('resets a vault that has no .obsidian directory yet', () => {
		// Reset may be the first thing that ever touches a fresh vault, and it skips
		// .obsidian during removal on purpose — so nothing else would create it.
		const vault = virginVault();
		const result = reset(vault);
		expect(result.status).toBe(0);
		expect(readFileSync(join(vault, 'Alpha Note.md'), 'utf8')).toContain('# Alpha Note');
		expect(() => readFileSync(join(vault, CONFIG_DIR, 'e2e-environment.json'))).not.toThrow();
	});

	it('preserves a filename whose normalisation form matters', () => {
		// The NFD fixture is the point of the path work. If reset normalised it,
		// the seed and the vault would stop agreeing and the probe would be testing
		// nothing.
		const vault = vaultWithDebris();
		reset(vault);
		const cafe = readdirSync(vault).find((name) => name.startsWith('Cafe'));
		expect(cafe).toBeDefined();
		expect([...(cafe as string)].map((character) => character.codePointAt(0))).toContain(0x301);
	});
});
