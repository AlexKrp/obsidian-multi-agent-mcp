/**
 * The generation CLI.
 *
 * Two modes today, each a function over injected parameters so both are unit
 * testable with no filesystem and no process: `write` regenerates the artifact,
 * `check` regenerates and compares it byte-for-byte. The third mode, `contract`
 * — the auditor that refuses a route without a schema, a stale document, a
 * breaking change, or an unknown error code or scope — is T4 and is deliberately
 * absent rather than stubbed.
 *
 * Nothing here imports a filesystem or a process. Both live one layer out, in
 * `src/contract/main.ts`, so the comparison that decides whether the contract has
 * drifted is literally the same function under test and in CI.
 *
 * Neither mode takes services: the document is a pure function of the routes, and
 * passing a service bag in would be the first step towards a document that varies
 * per installation. See `src/contract/document.ts`.
 */

import { buildOpenApiDocument, renderOpenApiDocument } from './document.js';

/** A generation mode. `contract` arrives in T4. */
export type SpecMode = 'write' | 'check';

export const SPEC_MODES: readonly SpecMode[] = Object.freeze(['write', 'check']);

/**
 * The process exit code for a usage or internal failure, kept distinct from
 * contract drift so a broken invocation is never mistaken for a clean gate.
 */
export const EXIT_ERROR = 2;

/**
 * The filesystem the modes are allowed to touch.
 *
 * Narrow on purpose: exactly the three operations generation needs, so a test
 * can supply an in-memory implementation and the runner cannot grow an accidental
 * ability to delete something.
 */
export interface SpecFileSystem {
	/** UTF-8 contents. Rejects when the file cannot be read. */
	read(path: string): Promise<string>;
	write(path: string, contents: string): Promise<void>;
	exists(path: string): Promise<boolean>;
}

export interface SpecWriteResult {
	readonly path: string;
	readonly bytes: number;
}

export type SpecCheckStatus = 'current' | 'stale' | 'missing';

export type SpecCheckResult =
	| { readonly status: 'current' }
	| { readonly status: 'stale'; readonly detail: string }
	| { readonly status: 'missing' };

/**
 * The process exit code each outcome earns.
 *
 * Only `current` succeeds. `stale` and `missing` share a code because they are
 * the same class of failure for a gate — the committed artifact does not match
 * the routes — but they stay distinct statuses because they have different
 * remedies, and `formatCheckOutcome` says which one it is. Collapsing them into
 * one status would send whoever is fixing it to the wrong place.
 */
export const CHECK_EXIT_CODES: Readonly<Record<SpecCheckStatus, number>> = Object.freeze({
	current: 0,
	stale: 1,
	missing: 1,
});

/** UTF-8 bytes, which is the unit a context window is actually spent in. */
export function byteLength(text: string): number {
	return new TextEncoder().encode(text).length;
}

/** Regenerate the document and write it to `path`. */
export async function write(path: string, fs: SpecFileSystem): Promise<SpecWriteResult> {
	const contents = renderOpenApiDocument(buildOpenApiDocument());
	await fs.write(path, contents);
	return { path, bytes: byteLength(contents) };
}

/**
 * Regenerate the document and compare it with the committed one, byte for byte.
 *
 * Byte equality rather than a parsed comparison on purpose. Two documents can
 * parse to the same object and differ in bytes — key order, indentation, a
 * trailing newline — and the committed artifact is what clients import and what
 * the breaking-change baseline reads. Anything short of byte equality would let
 * those differences accumulate unnoticed.
 */
export async function check(path: string, fs: SpecFileSystem): Promise<SpecCheckResult> {
	const expected = renderOpenApiDocument(buildOpenApiDocument());

	if (!(await fs.exists(path))) {
		return { status: 'missing' };
	}

	const actual = await fs.read(path);
	return actual === expected
		? { status: 'current' }
		: { status: 'stale', detail: describeDrift(expected, actual) };
}

/** What a differing line is quoted as, once truncated. */
const DRIFT_QUOTE_LIMIT = 120;

/** Shown where a side has run out of document. */
const DRIFT_ABSENT = '(document ends here)';

/** Shown where a line is present but empty, which is how a missing final newline reads. */
const DRIFT_EMPTY = '(empty line)';

/**
 * Locate the first difference in line terms.
 *
 * A byte count alone tells whoever has to fix it nothing. This names the line and
 * quotes both sides once, truncated — a locator, not a diff. The whole artifact is
 * a single file and `git diff` is the tool for reading it end to end; reproducing
 * a diff here would spend an agent's context to say less than `git diff` does.
 */
export function describeDrift(expected: string, actual: string): string {
	const expectedLines = expected.split('\n');
	const actualLines = actual.split('\n');
	const shared = Math.min(expectedLines.length, actualLines.length);

	for (let index = 0; index < shared; index += 1) {
		if (expectedLines[index] !== actualLines[index]) {
			return driftAt(index, expectedLines[index], actualLines[index]);
		}
	}

	// Every shared line matched, so the divergence is the boundary: one side has
	// content the other has none of. That is where a missing trailing newline or a
	// truncated artifact shows up, and it is exactly the case a naive length
	// comparison reports as nothing at all.
	return driftAt(shared, expectedLines[shared], actualLines[shared]);
}

function driftAt(line: number, expected: string | undefined, actual: string | undefined): string {
	return [
		`line ${line + 1}`,
		`generated: ${quote(expected)}`,
		`committed: ${quote(actual)}`,
	].join('\n');
}

function quote(line: string | undefined): string {
	if (line === undefined) {
		return DRIFT_ABSENT;
	}
	if (line === '') {
		return DRIFT_EMPTY;
	}
	return line.length > DRIFT_QUOTE_LIMIT ? `${line.slice(0, DRIFT_QUOTE_LIMIT)}\u2026` : line;
}

/** One report line, or a few. Kept beside the comparison it describes. */
export function formatCheckOutcome(path: string, result: SpecCheckResult): string {
	switch (result.status) {
		case 'current':
			return `${path} is current`;
		case 'missing':
			return `${path} is missing; run api:spec to generate it`;
		case 'stale':
			return `${path} is stale; run api:spec and commit the result\n${result.detail}`;
	}
}

/** One report line for a regeneration. */
export function formatWriteResult(result: SpecWriteResult): string {
	return `wrote ${result.path} (${result.bytes} bytes)`;
}