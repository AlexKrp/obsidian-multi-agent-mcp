/**
 * The process binding for the contract generator and auditor.
 *
 * Owns argv, `node:fs`, `git`, and the exit code — everything `cli.ts` and
 * `audit.ts` deliberately do not import, which is what keeps the modes
 * unit-testable with no filesystem and no process. `tools/openapi-spec.mjs` bundles
 * this entry point and runs it; nothing in the plugin imports it, so `main.js`
 * never grows it.
 */

import { execFileSync } from 'node:child_process';
import { access, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import process from 'node:process';

import { classifyBaselineFailure, formatAuditReport, type AuditReport } from './audit.js';
import {
	CHECK_EXIT_CODES,
	CONTRACT_EXIT_CODES,
	EXIT_ERROR,
	SPEC_MODES,
	check,
	contract,
	describeDrift,
	formatCheckOutcome,
	formatWriteResult,
	write,
	type BaselineRead,
	type SpecFileSystem,
	type SpecMode,
} from './cli.js';
import { breakingToolChanges, renderMcpTools, type ToolContract } from './mcp-tools.js';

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
 * Read the artifact's bytes at `HEAD`.
 *
 * Two commands rather than one, because "there is no baseline" and "git could not
 * answer" have to be different answers and only one of them may be allowed to
 * skip the breaking-change comparison:
 *
 * 1. `rev-parse --verify --quiet HEAD` settles the unborn-HEAD case — a repository
 *    with no commits — without matching on an error message at all.
 * 2. `show HEAD:<path>` reads the artifact. If the commit exists but the artifact
 *    does not, `classifyBaselineFailure` recognises git's one "does not exist in
 *    HEAD" message and reports `absent`. Anything else — not a repository, a
 *    corrupt object, git missing — is an `error`, which fails the gate.
 *
 * `execFileSync` with no shell: the path reaches git as one argument, so a path
 * with a space, a quote, or a `;` is a filename and never a command.
 */
function readBaseline(artifactPath: string): BaselineRead {
	if (!hasCommit()) {
		return { status: 'absent', reason: 'the repository has no commits yet' };
	}

	try {
		return { status: 'found', text: runGit(['show', `HEAD:${artifactPath}`]) };
	} catch (error: unknown) {
		const stderr = errorStderr(error);
		if (classifyBaselineFailure(stderr) === 'absent') {
			return { status: 'absent', reason: `${artifactPath} is not in HEAD` };
		}
		return {
			status: 'error',
			detail: `could not read the baseline for ${artifactPath} at HEAD: ${firstLine(stderr) || 'git failed'}`,
		};
	}
}

function hasCommit(): boolean {
	try {
		runGit(['rev-parse', '--verify', '--quiet', 'HEAD']);
		return true;
	} catch {
		return false;
	}
}

function runGit(args: readonly string[]): string {
	return execFileSync('git', [...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Git's stderr, without widening the thrown value to `any`. */
function errorStderr(error: unknown): string {
	if (typeof error !== 'object' || error === null) {
		return String(error);
	}
	const record: { readonly stderr?: unknown } = error;
	if (typeof record.stderr === 'string') {
		return record.stderr;
	}
	return record.stderr instanceof Buffer ? record.stderr.toString('utf8') : '';
}

function firstLine(text: string): string {
	return text.split('\n').find((line) => line.trim().length > 0)?.trim() ?? '';
}

/** The tool contract is committed beside the OpenAPI document it is generated from. */
function toolsPathFor(documentPath: string): string {
	return join(dirname(documentPath), 'mcp-tools.json');
}

/** Why the committed tool contract is not what the routes generate, or `null`. */
async function toolDrift(path: string): Promise<string | null> {
	if (!(await fileSystem.exists(path))) {
		return `${path} is missing; run api:spec to generate it`;
	}
	const committed = await fileSystem.read(path);
	const generated = renderMcpTools();
	return committed === generated
		? null
		: `${path} is stale; run api:spec and commit the result\n${describeDrift(generated, committed)}`;
}

/** Everything wrong with the tool contract: it is stale, or it breaks the one at HEAD. */
async function toolFindings(path: string): Promise<readonly string[]> {
	const baseline = readBaseline(path);
	if (baseline.status === 'error') {
		throw new Error(baseline.detail);
	}
	const drift = await toolDrift(path);
	return [
		...(drift === null ? [] : [drift]),
		...(baseline.status === 'absent'
			? []
			: breakingToolChanges(
					JSON.parse(baseline.text) as readonly ToolContract[],
					JSON.parse(renderMcpTools()) as readonly ToolContract[],
				)),
	];
}

/** Print what is wrong with the tool contract, and return the exit code it earns. */
function reportTools(path: string, findings: readonly string[]): number {
	if (findings.length === 0) {
		process.stdout.write(`${path} is current\n`);
		return 0;
	}
	process.stderr.write(`${findings.join('\n')}\n`);
	return 1;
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

	const tools = toolsPathFor(path);
	if (mode === 'write') {
		process.stdout.write(`${formatWriteResult(await write(path, fileSystem))}\n`);
		await fileSystem.write(tools, renderMcpTools());
		process.stdout.write(`wrote ${tools}\n`);
		return 0;
	}

	if (mode === 'contract') {
		const document = report(
			await contract({
				artifactPath: path,
				fs: fileSystem,
				readBaseline: () => Promise.resolve(readBaseline(path)),
			}),
		);
		return Math.max(document, reportTools(tools, await toolFindings(tools)));
	}

	const result = await check(path, fileSystem);
	const code = CHECK_EXIT_CODES[result.status];
	(code === 0 ? process.stdout : process.stderr).write(`${formatCheckOutcome(path, result)}\n`);
	const drift = await toolDrift(tools);
	return Math.max(code, reportTools(tools, drift === null ? [] : [drift]));
}

/**
 * Print an audit report to the stream its status implies.
 *
 * A failing report goes to stderr so a caller that only collects stdout cannot
 * mistake a gate that found problems for one that found none.
 */
function report(audit: AuditReport): number {
	const code = CONTRACT_EXIT_CODES[audit.status];
	const text = `${formatAuditReport(audit)}\n`;
	(code === 0 ? process.stdout : process.stderr).write(text);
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