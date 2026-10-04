/**
 * The shared harness for the search service tests.
 *
 * ## Why this file exists, and what it deliberately does not do
 *
 * The four search test files need the same three things — core's read ports over the mock
 * vault, a clock the test owns, and a yield the test can count — and duplicating them four
 * times would put four copies of a port implementation in the suite. `tests/unit/context.test.ts`
 * keeps its own copy inline, which is fine for one file and not for four.
 *
 * What this harness does **not** do is import the production adapter's assumptions:
 * `portsOver` is hand-assembled from the mock's own surface, exactly as
 * `tests/unit/vault-ports.test.ts` does, so a test cannot pass by reusing the mapping that
 * ships. It *does* use the real converters (`fileOf`, `structureOf`, `linkSnapshot`), because
 * those are the projection from Obsidian's shapes to the port's and a test that bypassed them
 * would be testing a mapping no caller gets.
 *
 * ## No timers, anywhere
 *
 * `manualClock` is advanced by hand, so a mid-scan deadline is reachable without a fake timer
 * and without a `setTimeout` in the repository. The budget tests go further and use the real
 * `RequestGuard` over a real `RateLimiter` rather than a stub, because the two signals this
 * suite distinguishes — `RATE_LIMITED` at admission and a `rate_limit` omission mid-scan — are
 * produced by the same bucket arithmetic in `src/core/ratelimit.ts`, and a stub would only
 * prove that the service calls whatever it was handed.
 */

import { ApiError } from '../../src/types.js';
import type { PathNormaliser } from '../../src/core/vault/paths.js';
import { nfcNormalise } from '../../src/core/vault/paths.js';
import {
	linkSnapshot,
	type StructureReader,
	type VaultFile,
	type VaultPorts,
} from '../../src/core/vault/ports.js';
import { fileOf, structureOf } from '../../src/integrations/obsidian-vault.js';
import type { MockApp } from '../mocks/obsidian.js';

/** The production normal form, named explicitly so a test cannot change it by accident. */
export const NORMALISE: PathNormaliser = nfcNormalise;

/**
 * A normal form that lower-cases, so a test can prove the normaliser is *used* rather than
 * merely present: a prefix written in the other case matches only when both sides go through
 * it, which is the same failure a decomposed prefix against a composed listing produces.
 */
export const lowerCaseNormalise: PathNormaliser = (raw) => raw.toLowerCase();

function vaultFileOf(file: NonNullable<ReturnType<MockApp['vault']['getFileByPath']>>): VaultFile {
	return fileOf(file as unknown as Parameters<typeof fileOf>[0]);
}

/** Core's read ports over the mock vault. Mirrors `tests/unit/vault-ports.test.ts`. */
export function portsOver(app: MockApp): VaultPorts {
	return {
		files: {
			getFile: async (path) => {
				const file = app.vault.getFileByPath(path);
				return file === null ? null : vaultFileOf(file);
			},
			listMarkdownFiles: async () => markdownListing(app),
			read: async (path) => {
				const file = app.vault.getFileByPath(path);
				if (file === null) {
					// What the production adapter raises, and what a search scan is documented
					// to catch rather than propagate.
					throw new ApiError('NOTE_NOT_FOUND', 'No note exists at that path in the vault.', {
						retryable: false,
						details: { path },
					});
				}
				const content = await app.vault.cachedRead(file).catch((error: unknown) => {
					// The port's contract, and the production adapter's behaviour
					// (`readFailed` in `src/integrations/obsidian-vault.ts`): a failed read is a
					// typed `ApiError`, never the raw third-party message. The mock throws a bare
					// `Error`, so the harness maps it — a service that catches only `ApiError`
					// would otherwise look as if it let a programming error escape.
					throw error instanceof ApiError
						? error
						: new ApiError('INTERNAL_ERROR', 'The note could not be read from the vault.', {
								retryable: true,
							});
				});
				return { content, size: Buffer.byteLength(content, 'utf8'), mtime: file.stat.mtime };
			},
		},
		structure: structureReaderOver(app.metadataCache),
	};
}

/** Every markdown file in the mock vault, as the port's own projection of them. */
export function markdownListing(app: MockApp): readonly VaultFile[] {
	return app.vault.getMarkdownFiles().map(vaultFileOf);
}

/** The index half of the ports, over the mock's metadata cache. */
export function structureReaderOver(cache: MockApp['metadataCache']): StructureReader {
	return {
		getStructure: async (path) => {
			const entry = cache.getCache(path);
			return entry === null ? null : structureOf(entry);
		},
		resolveLink: async (linkpath, sourcePath) => {
			const file = cache.getFirstLinkpathDest(linkpath, sourcePath);
			return file === null ? null : vaultFileOf(file);
		},
		linkSnapshot: async () => linkSnapshot(cache.resolvedLinks, cache.unresolvedLinks),
	};
}

/** A clock the test advances by hand, because the services read no clock of their own. */
export interface ManualClock {
	readonly now: () => number;
	advance(ms: number): void;
}

export function manualClock(startMs = 1_700_000_000_000): ManualClock {
	let at = startMs;
	return {
		now: () => at,
		advance: (ms: number) => {
			at += ms;
		},
	};
}

/**
 * Overrides a request helper accepts.
 *
 * `undefined` is permitted and means "absent", which is what a route does with a body that
 * omitted the field. `Partial<T>` cannot express that under `exactOptionalPropertyTypes`, and
 * for a cursor the difference between absent and present is the difference between the first
 * page and an `INVALID_ARGUMENT`.
 */
export type Overrides<T> = { [K in keyof T]?: T[K] | undefined };

/**
 * Merge request overrides, dropping the ones that are absent.
 *
 * An absent override is not an `undefined` **value** — it is no key at all, which is the
 * distinction `exactOptionalPropertyTypes` exists to enforce and which a spread of
 * `{ cursor?: string | undefined }` cannot express. A helper that passed one through would
 * build a request the production type forbids, and the test would be asserting against a shape
 * no route can send.
 */
export function withOverrides<T extends object>(base: T, over: Overrides<T>): T {
	const merged = { ...base } as Record<string, unknown>;
	for (const [name, value] of Object.entries(over)) {
		if (value !== undefined) {
			merged[name] = value;
		}
	}
	return merged as T;
}

/** A yield that records how many times the scan handed the event loop back. */
export function countingYield(): { readonly yield: () => Promise<void>; readonly calls: number } {
	const counter = { calls: 0, yield: async (): Promise<void> => {
		counter.calls += 1;
	} };
	return counter;
}
