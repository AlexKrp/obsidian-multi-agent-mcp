/**
 * The OpenAPI generation runner.
 *
 * `src/contract/main.ts` is TypeScript, so something has to run it. That something
 * is esbuild — this project's own bundler, already a dev dependency, and already
 * proven to resolve TypeScript's `.js` specifiers because `src/main.ts` is full of
 * them. A loader such as `tsx` or `jiti` would add a dependency to save the dozen
 * lines below, and a dependency added for convenience is one nobody chose.
 *
 * The bundle goes to a fresh directory under `os.tmpdir()` and that directory is
 * removed in a `finally`, so a run leaves nothing behind whether it succeeded,
 * reported contract drift, or failed to bundle at all. Nothing is ever written
 * inside the repository except the committed artifact itself.
 *
 * The bundle is then *executed*, not imported. A dynamic `import()` of a path this
 * file has just written is a pattern worth avoiding on its own merits, and running
 * it means the exit code, the report, and the `node:fs` adapter are all exercised
 * exactly as a caller would exercise them. It also puts this file outside the
 * bundle, so it shares no module state with the code it is testing.
 */

import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import esbuild from 'esbuild';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The entry point that owns argv, the filesystem, and the exit code. */
const CLI_ENTRY = 'src/contract/main.ts';

/**
 * Every temporary directory this tool creates is named with this prefix.
 *
 * Distinct from anything the tests or another agent's tooling would produce, so a
 * leftover is attributable to this tool rather than to whatever else was running.
 */
export const WORKSPACE_PREFIX = 'agentic-obsidian-openapi-';

/**
 * Exit code when the bundle could not be run at all.
 *
 * The same value `src/contract/cli.ts` uses for a usage error, duplicated because
 * this file sits outside the bundle and cannot import it.
 */
const EXIT_ERROR = 2;

/**
 * Bundle the generator, run it, and clean the workspace up however this ends.
 *
 * `argv` is forwarded untouched. The runner deliberately has no usage message and
 * no mode list of its own: `src/contract/main.ts` owns both, so there is one place
 * to change rather than two that can disagree.
 *
 * @param {{ argv: readonly string[], root?: string }} options
 * @returns {Promise<{ ok: boolean, code: number, workspace: string }>}
 */
export async function runSpec({ argv, root = REPO_ROOT }) {
	const workspace = await mkdtemp(join(tmpdir(), WORKSPACE_PREFIX));

	try {
		const bundle = join(workspace, 'openapi-spec.mjs');

		await esbuild.build({
			entryPoints: [resolve(root, CLI_ENTRY)],
			outfile: bundle,
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'node18',
			logLevel: 'silent',
			// The contract generator imports nothing from `obsidian`. Keeping it
			// external means a future breach of that rule fails loudly as an
			// unresolved import in a Node process, instead of quietly inlining a
			// desktop-only module into a bundle generated on a command line.
			external: ['obsidian'],
		});

		const code = await new Promise((settle) => {
			const child = spawn(process.execPath, [bundle, ...argv], {
				cwd: root,
				stdio: 'inherit',
			});
			child.on('error', () => settle(EXIT_ERROR));
			child.on('close', (exitCode) => settle(exitCode ?? EXIT_ERROR));
		});

		return { ok: code === 0, code, workspace };
	} finally {
		await rm(workspace, { recursive: true, force: true });
	}
}

const invokedDirectly =
	process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
	const code = await runSpec({ argv: process.argv.slice(2) }).then(
		(result) => result.code,
		(error) => {
			process.stderr.write(`generation failed: ${error instanceof Error ? error.message : String(error)}\n`);
			return EXIT_ERROR;
		},
	);

	process.exitCode = code;
}