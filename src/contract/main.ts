/**
 * The process binding for the contract generator.
 *
 * Owns argv, `node:fs`, and the exit code — everything `cli.ts` deliberately does
 * not import, which is what keeps the modes unit-testable with no filesystem and no
 * process. `tools/openapi-spec.mjs` bundles this entry point and runs it; nothing
 * in the plugin imports it, so `main.js` never grows it.
 */

import { access, readFile, writeFile } from 'node:fs/promises';
import process from 'node:process';

import {
	CHECK_EXIT_CODES,
	EXIT_ERROR,
	SPEC_MODES,
	check,
	formatCheckOutcome,
	formatWriteResult,
	write,
	type SpecFileSystem,
	type SpecMode,
} from './cli.js';

/**
 * Paths resolve against the working directory, which the runner sets to the
 * repository root — so `api/openapi.json` in an npm script and the path a caller
 * passes on the command line mean the same file.
 */
const fileSystem: SpecFileSystem = {
	read: (path) => readFile(path, 'utf8'),
	write: (path, contents) => writeFile(path, contents, 'utf8'),
	exists: (path) => access(path).then(() => true, () => false),
};

function isSpecMode(value: string): value is SpecMode {
	return SPEC_MODES.some((known) => known === value);
}

/**
 * Run one mode and return the process exit code.
 *
 * The single place the usage contract is written down: the runner forwards argv
 * untouched and has no message of its own, so there is nothing to keep in step.
 */
async function main(argv: readonly string[]): Promise<number> {
	const [mode, path, ...rest] = argv;

	if (mode === undefined || path === undefined || rest.length > 0) {
		process.stderr.write(`usage: <openapi-spec> <${SPEC_MODES.join('|')}> <path>\n`);
		return EXIT_ERROR;
	}

	// Rejected rather than defaulted. Silently treating an unknown mode as `check`
	// would report "current" for a mode that checked nothing, which is the one
	// failure a contract gate must never make.
	if (!isSpecMode(mode)) {
		process.stderr.write(`unknown mode '${mode}'; expected ${SPEC_MODES.join(' or ')}\n`);
		return EXIT_ERROR;
	}

	if (mode === 'write') {
		process.stdout.write(`${formatWriteResult(await write(path, fileSystem))}\n`);
		return 0;
	}

	const result = await check(path, fileSystem);
	const code = CHECK_EXIT_CODES[result.status];
	(code === 0 ? process.stdout : process.stderr).write(`${formatCheckOutcome(path, result)}\n`);
	return code;
}

main(process.argv.slice(2)).then(
	(code) => {
		// `exitCode` rather than `process.exit()`, so the report is flushed first.
		process.exitCode = code;
	},
	(error: unknown) => {
		process.stderr.write(`generation failed: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = EXIT_ERROR;
	},
);