/**
 * The Obsidian-backed implementations of the vault read ports.
 *
 * Everything under `src/core/` imports nothing from `obsidian`, which is what
 * makes the core testable without a running editor. This module is the boundary:
 * the only place allowed to name `TFile`, `TFolder`, `CachedMetadata`, `Vault`, and
 * `MetadataCache`, and it does so on behalf of the ports `src/core/vault/ports.ts`
 * declares. The precedent is `DependencyProbe`, and `obsidian-path.ts` in this same
 * directory.
 *
 * ## Every import here is `import type`
 *
 * `node_modules/obsidian` is a declaration-only package: its `package.json` carries
 * `"main": ""` and ships no JavaScript at all. A value import therefore cannot
 * resolve outside a running Obsidian, and this module has no reason to want one —
 * it projects values and forwards calls, so TypeScript can erase every import in it
 * and the module becomes loadable by a test that only wants its pure functions.
 * `obsidian-path.ts` has to take a *value* (`normalizePath` is a function to call),
 * which is why it is the one module in this directory that cannot be unit tested.
 *
 * ## The projection is the point, not an inconvenience
 *
 * `src/core/vault/ports.ts` declares `mtime` and `size` flat on `VaultFile`, and a
 * real `TFile` does not satisfy that: it carries `stat`, which also has `ctime`
 * that no read path uses. So this module projects. The consequence is that no
 * object the core holds is an Obsidian object — the core cannot mutate one by
 * alias, and cannot accidentally reach a method the port did not intend to offer.
 *
 * `TFileUnportedIsOnlyVaultAndStat` below is the compile-time half of that argument.
 * It fails the moment Obsidian adds a field to `TFile`, which is the moment somebody
 * should be asked whether the port needs it.
 */

import type { CachedMetadata, MetadataCache, TFile, TFolder, Vault } from 'obsidian';

import { ApiError } from '../errors.js';
import { NO_LOG, type ApiLog } from '../core/log.js';
import {
	EMPTY_STRUCTURE,
	linkSnapshot,
	propertyStringList,
	type CachedHeading,
	type CachedLink,
	type CachedStructure,
	type FileSnapshot,
	type LinkSnapshot,
	type VaultFile,
	type VaultFolder,
	type VaultPorts,
	type VaultReader,
	type StructureReader,
} from '../core/vault/ports.js';

/* ------------------------------------------------------------------------- *
 * Compile-time proofs
 * ------------------------------------------------------------------------- */

/** Fails to compile unless the asserted relation holds. Erased entirely. */
type Assert<T extends true> = T;

/** The members of `Real` the port does not carry. */
type Unported<Real, Port> = Exclude<keyof Real, keyof Port>;

/**
 * Compile-time proof that a real `TFile` differs from `VaultFile` in exactly two
 * members, and that both are ones no service reads.
 *
 * `vault` is the back-reference to the whole class, which is the reason this port
 * exists at all: a mock file cannot honestly be a `TFile` without implementing
 * thirty members of untested fake. `stat` is the wrapper whose two interesting
 * fields the port flattens and whose third, `ctime`, nothing reads.
 *
 * If Obsidian ever adds a field — `TFile.cache`, say — this stops compiling and the
 * port has to be argued about rather than silently inheriting a new member. That is
 * the intended moment, and it is the same contract `tests/mocks/obsidian.ts` asserts
 * from the other side with `TFileFitsMockFile`.
 */
export type TFileUnportedIsOnlyVaultAndStat = Assert<
	Unported<TFile, VaultFile> extends 'vault' | 'stat' ? true : false
>;

/**
 * The same proof for folders: `children`, `isRoot()` and `parent` are the only members the
 * port does not carry, and all three are traversal affordances a read has no use for.
 *
 * `parent` is the third because `VaultFolder` names it `parentPath` and carries a **string**.
 * It used to carry a `VaultFolder` and recurse to the root, which is
 * `docs/internal/audit-obsidian-api.md` OBS-API-007 — every `fileOf` allocated one object per level
 * and no caller read them. Keyed on `parent` rather than `parentPath` because the assertion
 * asks what `TFolder` has that the port does not, and the answer is the field *by name*.
 */
export type TFolderUnportedIsOnlyTraversal = Assert<
	Unported<TFolder, VaultFolder> extends 'vault' | 'children' | 'isRoot' | 'parent' ? true : false
>;

/* ------------------------------------------------------------------------- *
 * Projections
 * ------------------------------------------------------------------------- */

/**
 * A folder, minus the traversal surface.
 *
 * `children` and `isRoot()` are dropped deliberately. A read needs a folder to
 * report a name and to compare a path prefix; anything that wanted to walk the tree
 * would be doing a vault scan, and that belongs to `listMarkdownFiles` where the
 * read budget can charge for it.
 *
 * `parentPath` is a **string**, not a recursive projection. It used to recurse to the root,
 * so every `fileOf` allocated one `VaultFolder` per level — OBS-API-007 measured ~15,000
 * objects per request on a 5,000-note vault three deep — and no caller read any of them,
 * because `path` already carries the whole chain.
 */
function folderOf(folder: TFolder): VaultFolder {
	return {
		path: folder.path,
		name: folder.name,
		parentPath: folder.parent === null ? null : folder.parent.path,
	};
}

/**
 * A file, minus the back-reference and with `stat` flattened.
 *
 * `mtime` and `size` are read from `stat` at the moment of projection, so a caller
 * holding a `VaultFile` has a consistent pair from one instant rather than two
 * possibly-different reads of a mutable object.
 *
 * `basename` and `extension` are taken from the file rather than recomputed from
 * `path`: Obsidian already derived them, and re-deriving is how a note whose name
 * contains a dot ends up with the wrong two.
 */
export function fileOf(file: TFile): VaultFile {
	return {
		path: file.path,
		name: file.name,
		basename: file.basename,
		extension: file.extension,
		mtime: file.stat.mtime,
		size: file.stat.size,
		parent: file.parent === null ? null : folderOf(file.parent),
	};
}

/**
 * Every tag of a note, from its properties and its text, each once and with its `#`.
 *
 * `CachedMetadata.tags` holds only the inline ones. Obsidian's `getAllTags` joins the two, but it is
 * a runtime import this module cannot make; see the header.
 */
function tagsOf(cache: CachedMetadata): readonly string[] {
	const declared = propertyStringList(propertiesOf(cache.frontmatter), 'tags').map((tag) =>
		tag.startsWith('#') ? tag : `#${tag}`,
	);
	const inline = (cache.tags ?? [])
		.map((tag) => tag?.tag)
		.filter((tag): tag is string => typeof tag === 'string' && tag.length > 0);
	return Object.freeze([...new Set([...declared, ...inline])]);
}

/**
 * The parts of a cached entry the port carries, with every value narrowed.
 *
 * `CachedMetadata` is the least trustworthy type in the plugin's dependency: every
 * field is optional, `frontmatter` is `Record<string, any>`, and a note that was
 * never indexed has no entry at all. So each field is checked rather than asserted,
 * a malformed element is skipped rather than propagated, and the result is frozen.
 *
 * Skipping rather than throwing is the deliberate half. Obsidian's cache is an index
 * that is being rebuilt while it is read; a half-populated entry is a state the
 * plugin passes through routinely. Failing the whole read because one cached tag
 * entry was malformed would turn a cache-timing artefact into a user-visible error,
 * and the cache is not the source of truth for content anyway.
 */
export function structureOf(cache: CachedMetadata): CachedStructure {
	return {
		properties: propertiesOf(cache.frontmatter),
		tags: tagsOf(cache),
		headings: Object.freeze(
			(cache.headings ?? [])
				.map((heading): CachedHeading | null =>
					typeof heading?.heading === 'string' && isHeadingLevel(heading.level)
						? { text: heading.heading, level: heading.level }
						: null,
				)
				.filter((heading): heading is CachedHeading => heading !== null),
		),
		links: Object.freeze(
			(cache.links ?? [])
				.map((link): CachedLink | null =>
					typeof link?.link === 'string' && link.link.length > 0
						? { link: link.link, original: link.original ?? link.link }
						: null,
				)
				.filter((link): link is CachedLink => link !== null),
		),
	};
}

/** A heading level is 1 to 6, and anything else is not one. */
function isHeadingLevel(level: unknown): level is number {
	return typeof level === 'number' && Number.isInteger(level) && level >= 1 && level <= 6;
}

/**
 * Frontmatter, with every value reduced to `unknown` and the bag frozen.
 *
 * This is the whole reason the port's property values are `unknown`. Obsidian
 * declares the source as `Record<string, any>`, so anything typed here would be an
 * unbacked claim about a third party's index; and `any` flowing onward would put
 * the mistake three modules away from its cause. Narrowing at the boundary — into
 * `unknown`, then through `propertyString` and its siblings — is what makes the
 * mistake findable.
 *
 * A `frontmatter` that is not a plain object is treated as absent rather than
 * coerced: spreading something else, such as a `Date`, into a record
 * would produce keys nobody asked for.
 */
function propertiesOf(frontmatter: unknown): Readonly<Record<string, unknown>> {
	if (typeof frontmatter !== 'object' || frontmatter === null || Array.isArray(frontmatter)) {
		return Object.freeze({});
	}
	return Object.freeze({ ...(frontmatter as Record<string, unknown>) });
}

/* ------------------------------------------------------------------------- *
 * Error mapping
 * ------------------------------------------------------------------------- */

/**
 * A message that says nothing about the host.
 *
 * docs/internal/security.md, "Error hygiene": no stack traces, no raw third-party messages,
 * no host filesystem paths outside the vault. Obsidian's read errors name absolute
 * paths such as `/Users/<name>/Vault/Projects/Roadmap.md`, so forwarding one would
 * hand a local process the user's home directory and their vault's location on
 * disk. The stable code says everything an agent can act on; the original is
 * available to the developer's console under the plugin's own debug setting, which
 * is the one place a host path belongs.
 */
const READ_FAILED_MESSAGE = 'The note could not be read from the vault.';

/**
 * Wrap a failed vault read as a typed error.
 *
 * One error for every read failure, whatever Obsidian threw. The alternative — a
 * distinct code per failure mode — would mean classifying third-party exceptions we
 * do not control, and the classification would drift the first time Obsidian
 * reworded one. `INTERNAL_ERROR` is `retryable`, which is the honest answer for a
 * read that failed for a reason this layer cannot name.
 *
 * An `ApiError` raised inside the call passes through untouched, so a typed refusal
 * from a deeper layer is not flattened into `INTERNAL_ERROR`.
 */
function readFailed(error: unknown): ApiError {
	if (error instanceof ApiError) {
		return error;
	}
	return new ApiError('INTERNAL_ERROR', READ_FAILED_MESSAGE, { retryable: true, cause: error });
}

/* ------------------------------------------------------------------------- *
 * The adapter
 * ------------------------------------------------------------------------- */

/**
 * Build the read ports over a real `Vault` and `MetadataCache`.
 *
 * Both are read live on every call and nothing is cached here. That is a
 * requirement, not an omission: the metadata cache is eventually consistent and an
 * agent must see its own writes, so a second layer of memoisation in this adapter
 * would turn a caching nuance into a read-your-writes failure — a correctness bug
 * (AGENTS.md, "Both, for a team of agents").
 *
 * `vault` and `metadataCache` are taken from an `App` at composition time in
 * `src/main.ts`; nothing here reaches for a global.
 */
export function createObsidianVaultPorts(vault: Vault, metadataCache: MetadataCache, log: ApiLog = NO_LOG): VaultPorts {
	return {
		files: createVaultReader(vault, log),
		structure: createStructureReader(metadataCache),
	};
}

/** The file-reading half of the ports. */

/** The one extension this API serves. Obsidian's own note extension, not a guess. */
const MARKDOWN_EXTENSION = 'md';

/**
 * A file this API will not read.
 *
 * The extension is echoed because it is a property of the *vault*, not of the caller: it names
 * what kind of file was found, so an agent can branch on `.canvas` versus `.png` and ask a
 * question worth asking. `src/core/vault/paths.ts` refuses to echo the rejected *path* for the
 * opposite reason, and the two rules do not conflict — one is the caller's text, this is a fact
 * about a file the vault already holds.
 */
function notANote(extension: string): ApiError {
	return new ApiError('INVALID_ARGUMENT', 'This operation reads Markdown notes, and that path names a different file type.', {
		retryable: false,
		recovery: { action: 'retry_with_different_target' },
		details: { reason: 'not_a_note', extension, accepted: MARKDOWN_EXTENSION },
	});
}

export function createVaultReader(vault: Vault, log: ApiLog = NO_LOG): VaultReader {
	return {
		getFile(path: string): Promise<VaultFile | null> {
			// `getFileByPath` is an in-memory lookup, so resolving is free and a miss is
			// an ordinary answer rather than an error the route has to translate.
			const file = vault.getFileByPath(path);
			return Promise.resolve(file === null ? null : fileOf(file));
		},

		listMarkdownFiles(): Promise<readonly VaultFile[]> {
			return Promise.resolve(vault.getMarkdownFiles().map((file) => fileOf(file)));
		},

		read(path: string): Promise<FileSnapshot> {
			const file = vault.getFileByPath(path);
			if (file === null) {
				return Promise.reject(
					new ApiError('NOTE_NOT_FOUND', 'No note exists at that path in the vault.', {
						retryable: false,
						details: { path },
					}),
				);
			}
			// **Plaintext gate, at the port boundary rather than in a route**, so no caller can
			// reach `cachedRead` with a file that is not a note. Obsidian documents `cachedRead`
			// as reading "the content of a plaintext file"; it does not check, and UTF-8 decoding
			// arbitrary bytes yields U+FFFD — so a PNG would come back as mojibake with a `size`
			// that contradicts `stat.size`, no frontmatter, no headings, and a confident 200. A
			// wrong answer wearing a success shape is the failure this repository is organised
			// against, so the refusal is here. See `docs/internal/audit-obsidian-api.md` OBS-API-002.
			//
			// `INVALID_ARGUMENT` and not `INVALID_PATH`: the path policy in
			// `src/core/vault/paths.ts` is about path *shape*, and this path is well formed.
			// The caller's parameter names a real file this operation cannot serve, which is
			// exactly what a 400 is for — and every route's `400` already publishes this code,
			// so the refusal adds no new contract surface.
			if (file.extension !== MARKDOWN_EXTENSION) {
				return Promise.reject(notANote(file.extension));
			}
			// `cachedRead` and not `read`: this path charges the same budget either way
			// (`docs/internal/concurrency.md`, "Deliberate overcounting") and going to disk for
			// content the plugin is about to hand back would waste the user's editor.
			// A write path must use `read`, and gets its own port.
			//
			// The stat is taken *after* the content resolves, so it is at least as new as
			// the bytes. The reverse order would let a concurrent write produce a `size`
			// that contradicts the content beside it, which is the failure `FileSnapshot`
			// exists to make unrepresentable.
			return vault
				.cachedRead(file)
				.then((content) => ({
					content,
					// Byte length of what was actually returned, so the two cannot
					// disagree even if `stat` is stale. `size` on disk is a different
					// fact and is available from `getFile`.
					size: Buffer.byteLength(content, 'utf8'),
					mtime: file.stat.mtime,
				}))
				.catch((error: unknown) => {
					// Here, because a search leaves the note out and carries on, so nothing above would tell.
					log.debug('a note could not be read', { path }, error);
					throw readFailed(error);
				});
		},
	};
}

/**
 * The metadata-cache half of the ports.
 *
 * Takes only the cache: every question it answers is an index question, and
 * accepting a `Vault` it never calls would be a parameter that exists to make a
 * dependency look tidy. A caller that wants a file asks `VaultReader`.
 */
export function createStructureReader(metadataCache: MetadataCache): StructureReader {
	return {
		getStructure(path: string): Promise<CachedStructure | null> {
			// `getCache` rather than `getFileCache`, so no `TFile` lookup is needed for a
			// path-only query — and so a caller can ask about a path the vault does not
			// have, which is a real pre-filter question ("is this candidate gone?").
			const cache = metadataCache.getCache(path);
			return Promise.resolve(cache === null ? null : structureOf(cache));
		},

		resolveLink(linkpath: string, sourcePath: string): Promise<VaultFile | null> {
			const file = metadataCache.getFirstLinkpathDest(linkpath, sourcePath);
			return Promise.resolve(file === null ? null : fileOf(file));
		},

		linkSnapshot(): Promise<LinkSnapshot> {
			// Copied and deep-frozen by `linkSnapshot`, because the live tables are
			// mutated while Obsidian resolves links and a traversal that iterates them
			// without a copy watches keys appear underneath itself. See the module
			// header in `src/core/vault/ports.ts`.
			return Promise.resolve(linkSnapshot(metadataCache.resolvedLinks, metadataCache.unresolvedLinks));
		},
	};
}

/**
 * The structure of a path, or the empty structure when the cache holds no entry.
 *
 * **Not** used by `getStructure`, and deliberately so. A `null` miss is the honest
 * answer for "Obsidian has not indexed this yet", and collapsing it into an empty
 * structure would make a cache miss indistinguishable from a note with nothing in
 * it — the quiet wrong answer `docs/internal/testing.md` asks the harness to make testable
 * (`cached: false`).
 *
 * Exported for the pre-filter path, where a candidate is being tested for *absence*
 * of a tag or property and a miss is the same answer as an empty entry.
 */
export function structureOrEmpty(cache: CachedMetadata | null): CachedStructure {
	return cache === null ? EMPTY_STRUCTURE : structureOf(cache);
}
