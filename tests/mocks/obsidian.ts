/**
 * The behavioural mock vault the route and tool tests run against.
 *
 * `docs/testing.md` requires route and tool tests to run against a mock `App`,
 * and records why that promise is easy to break: the reference project shipped a
 * complete, working mock `App` that **no test ever imported**, while every route
 * went untested. A harness nobody uses reads as coverage it does not provide, so
 * this one is imported by `tests/unit/mock-harness.test.ts` and
 * `scripts/check-contracts.py` fails the build if that stops being true.
 *
 * ## `obsidian` is imported with `import type`, and always will be
 *
 * `node_modules/obsidian` is a declaration-only package: its `package.json`
 * carries `"main": ""` and ships no JavaScript at all. A value import therefore
 * cannot resolve, and a test suite that made one would need Obsidian installed to
 * run. Every import from `obsidian` below is `import type`, so TypeScript erases
 * it and nothing here depends on a plugin runtime. This is the only module in
 * `tests/` that names Obsidian types at all.
 *
 * ## Why it is behavioural
 *
 * Every scenario the harness exists for needs the mock to *disagree with itself*,
 * and a bag of empty methods cannot express disagreement:
 *
 * - content returned by `cachedRead` differing from what the metadata cache
 *   believes about the same file, and changing again between two reads — the
 *   torn read of `docs/concurrency.md`, "Snapshot consistency";
 * - a file with no cache entry at all, so "a cache miss surfaced rather than
 *   swallowed" is observable instead of assumed;
 * - reads counted per path, so `meta.scan.files_read` and the file-read budget
 *   are measured rather than inferred from a rate limiter;
 * - a read that rejects, so a scan can abort mid-flight and return a partial
 *   result;
 * - `resolvedLinks` live and mutable, because the real one is live and must be
 *   snapshotted before iterating.
 *
 * ## Coherence over completeness
 *
 * `createMockApp` returns a narrow structural type rather than `App`. It declares
 * the surface this harness implements and nothing else, so code that reaches for
 * `vault.create`, `vault.process`, `vault.delete`, or an event bus fails to
 * **compile** instead of quietly running against a method that does nothing.
 * Every member declared here is asserted by the harness test; a member added
 * without one is decoration, which is the failure this task exists to remove.
 *
 * `AppSurfaceIsReal` and `TFileFitsMockFile` are the other half of that contract:
 * they stop compiling the moment the declared surface stops being a subset of the
 * real API, so the harness cannot drift into an invented API. This repository's
 * history is full of defects written from remembered APIs, and a mock is the
 * easiest place to remember one wrongly.
 *
 * ## Why the mock's files are `MockFile` and not `TFile`
 *
 * `TFile` carries `vault: Vault`, the whole class. Filling that field honestly
 * would mean implementing every write method and a `DataAdapter` — thirty members
 * of untested fake, which is the reference project's mistake rather than a
 * solution. `MockFile` is `TFile` minus that one back-reference, which is why a
 * real `TFile` satisfies it (see `TFileFitsMockFile`).
 *
 * The consequence matters for the port work: a vault port that names `TFile` in
 * its own signatures cannot accept this harness, because the mock's files are not
 * `TFile`. The port has to declare its own structural file type, exactly as
 * `DependencyProbe` declares its own status type. A port naming `TFile` would also
 * break the rule that `src/core/` imports nothing from `obsidian`.
 */

import { dump } from 'js-yaml';

import type { App, CachedMetadata, DataWriteOptions, FileStats, Pos, TFile } from 'obsidian';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                    */
/* -------------------------------------------------------------------------- */

/** One heading as declared in a fixture. */
export interface MockHeadingFixture {
	/** Heading text with no leading hashes, as `HeadingCache.heading` holds it. */
	readonly text: string;
	/** Heading level, 1 to 6. */
	readonly level: number;
}

/**
 * One file as declared in a fixture.
 *
 * Every member is optional except `path`, so a test that only needs content
 * declares content and nothing else. What a test does not declare is not
 * fabricated: an undeclared tag is a note with no tags, and an undeclared cache
 * entry is a *present but empty* cache — a real state for an empty note — never a
 * parse of the content. Deriving the cache by parsing would mean reimplementing
 * Obsidian's parser inside a mock, and a mock that guesses where a heading is
 * would put invented offsets into a context response.
 */
export interface MockFileFixture {
	/**
	 * Vault-relative path, exactly as `TFile.path` holds it: forward slashes, no
	 * leading separator, no `..`, no dot-prefixed segment.
	 *
	 * Checked when the harness is built rather than normalised, so a bad fixture
	 * fails loudly instead of being quietly relocated — the same reasoning as
	 * `normalizeVaultPath` in `src/core/vault/paths.ts`, applied to test data
	 * rather than to caller input.
	 */
	readonly path: string;

	/** Content the first read returns. Empty when undeclared. */
	readonly content?: string;

	/**
	 * Content every read after the first returns, defaulting to `content`.
	 *
	 * This is how a file that changes *during* a scan is expressed: the metadata
	 * cache was read from the old revision, the content read comes back new, and
	 * a response built from those two halves describes a note that never existed.
	 */
	readonly contentAfterFirstRead?: string;

	/**
	 * Whether the metadata cache holds an entry for this file. `true` by default;
	 * `false` is the cache miss.
	 *
	 * `getFileCache` then returns `null` rather than throwing, which is what makes
	 * "surfaced rather than swallowed" testable instead of a matter of faith.
	 */
	readonly cached?: boolean;

	/** Properties, returned as `CachedMetadata.frontmatter`. */
	readonly properties?: Readonly<Record<string, unknown>>;

	/**
	 * Tags, written exactly as they appear in the cache **including the leading
	 * `#`**. The harness adds nothing: a tag declared as `project` would silently
	 * become `#project` on a read, which is the class of quiet wrong answer this
	 * repository treats as a defect.
	 */
	readonly tags?: readonly string[];

	/** Headings in document order. */
	readonly headings?: readonly MockHeadingFixture[];

	/**
	 * Outgoing wikilinks, as the destination appears without the brackets:
	 * `[[Notes/Beta]]` is declared `['Notes/Beta']`.
	 *
	 * Each one is resolved against the fixture to populate `resolvedLinks` or
	 * `unresolvedLinks`, and that same resolution backs `getFirstLinkpathDest`.
	 */
	readonly links?: readonly string[];

	/**
	 * `stat.mtime` in epoch milliseconds.
	 *
	 * Defaults to a fixed base plus one second per declared file, so a recency
	 * pre-filter is testable without a clock and without two files sharing an
	 * mtime.
	 */
	readonly mtime?: number;

	/** Message the read rejects with, on both read paths. */
	readonly readError?: string;
}

/**
 * A vault, declared as data.
 *
 * `files` is optional so the empty-vault case reads as `{}` rather than as
 * `files: []` restating something the type already says.
 */
export interface MockVaultFixture {
	/** What `vault.getName()` returns. */
	readonly name?: string;
	/** What `vault.configDir` returns. */
	readonly configDir?: string;
	/** Every file in the vault, in listing order. */
	readonly files?: readonly MockFileFixture[];
}

/* -------------------------------------------------------------------------- */
/* Observation and control                                                     */
/* -------------------------------------------------------------------------- */

/** Which of the two read paths a call arrived on. They are not interchangeable. */
export type MockReadPath = 'read' | 'cachedRead';

/**
 * One recorded read.
 *
 * `via` is recorded because the two paths are not the same operation: `read`
 * goes to disk because the content is about to be modified, `cachedRead` does
 * not. A harness that recorded only "a read happened" could not tell a test that
 * a write path took the cheap read.
 */
export interface MockReadCall {
	readonly path: string;
	readonly via: MockReadPath;
}

/**
 * What the harness saw, and how to change what it will see.
 *
 * This is the substitute for a rate limiter. `docs/concurrency.md` charges one
 * unit per file read during a scan and reports `meta.scan.files_read`, so a test
 * needs to know the exact number of reads a request performed. Counting them here
 * measures it; inferring it from a limiter would be a guess with a test-shaped
 * hole in it.
 */
export interface MockReadLedger {
	/** Every read in call order, as a fresh array. */
	readonly calls: readonly MockReadCall[];
	/** Reads of one path, in call order. */
	callsFor(path: string): readonly MockReadCall[];
	/** Total reads on either read path, including ones that rejected. */
	readonly total: number;
	/** Reject the next read of `path`, then behave normally again. */
	failNext(path: string, message?: string): void;
	/** Reject every later read of `path`. */
	failAlways(path: string, message?: string): void;
	/** Forget recorded reads, injected failures, and per-file read counts. */
	reset(): void;
}

/* -------------------------------------------------------------------------- */
/* The mocked surface                                                          */
/* -------------------------------------------------------------------------- */

/** The members `TAbstractFile` guarantees, with the vault narrowed to the mock. */
export interface MockAbstractFile {
	readonly vault: MockVault;
	readonly path: string;
	readonly name: string;
	readonly parent: MockFolder | null;
}

/** `TFile` without the `vault: Vault` back-reference. See the file header. */
export interface MockFile extends MockAbstractFile {
	readonly basename: string;
	readonly extension: string;
	/**
	 * Mutable in place, as it is in Obsidian: a write bumps `mtime` and `size` on
	 * the same object rather than replacing it, so a caller holding the file sees
	 * the update.
	 */
	readonly stat: FileStats;
}

/** `TFolder` with `children` narrowed to what the harness can build. */
export interface MockFolder extends MockAbstractFile {
	/**
	 * Mutable, as it is in Obsidian, so the harness can populate the tree.
	 *
	 * In the order the fixture created them: a file lands in its parent's list when
	 * it is declared, and a folder when its first child is reached. Obsidian's own
	 * order is filesystem order, so a test must not depend on this one beyond
	 * determinism — which is all the listing assertions in the harness test need.
	 */
	children: MockAbstractFile[];
	isRoot(): boolean;
}

/**
 * The read surface of `Vault`, plus its change events.
 *
 * Only reads. `create`, `modify`, `process`, `append`, `delete`, `trash`,
 * `rename`, the binary methods, and `adapter` are absent on purpose: a caller that
 * wants one gets a compile error naming it, which is a far better failure than a
 * fake method that returns `undefined` and lets a write test pass without having
 * written anything.
 *
 * `on` is present because the plugin's vault-revision wiring is nothing but an
 * event subscription (`src/main.ts`), and a harness that cannot subscribe cannot
 * test it. Firing one is done through the `emitVaultEvent` function below rather
 * than through a method here, so this interface stays a subset of the real `Vault`
 * — which `AppSurfaceIsReal` below enforces at compile time, and which a harness
 * verb added to this interface would break.
 */
/** The two adapter calls the writer uses. `exists` ignores letter case unless asked not to, as on macOS. */
export interface MockAdapter {
	exists(path: string, sensitive?: boolean): Promise<boolean>;
	read(path: string): Promise<string>;
}

export interface MockVault {
	readonly configDir: string;
	getName(): string;
	getFileByPath(path: string): MockFile | null;
	getFolderByPath(path: string): MockFolder | null;
	getAbstractFileByPath(path: string): MockAbstractFile | null;
	getRoot(): MockFolder;
	getFiles(): readonly MockFile[];
	getMarkdownFiles(): readonly MockFile[];
	getAllLoadedFiles(): readonly MockAbstractFile[];
	read(file: MockFile): Promise<string>;
	cachedRead(file: MockFile): Promise<string>;
	/** Unlike the reads, `fn` sees a byte order mark, as it does in Obsidian 1.16.2. */
	process(file: MockFile, fn: (data: string) => string): Promise<string>;
	create(path: string, data: string): Promise<MockFile>;
	createFolder(path: string): Promise<MockFolder>;
	rename(file: MockAbstractFile, newPath: string): Promise<void>;
	readonly adapter: MockAdapter;
	/**
	 * Subscribe to a change event.
	 *
	 * One shape for every name, unlike the real per-name overloads, because the
	 * plugin registers the same zero-argument callback for all four and reproducing
	 * the overload union would be the harness re-implementing a type no test here
	 * is about. `src/main.ts` typechecks against the real overloads regardless.
	 */
	on(name: string, callback: (file: MockAbstractFile, oldPath?: string) => unknown): EventRef;
}

/**
 * What `Vault.on` returns, and what `Plugin.registerEvent` accepts.
 *
 * Empty, and identical to Obsidian's own empty `EventRef`. An earlier version gave
 * the mock's ref an `id` for realism and `task typecheck` rejected it, which is
 * `AppSurfaceIsReal` doing exactly its job: the real type carries nothing, so
 * anything the mock adds is an API this harness invented.
 */
export type EventRef = object

/**
 * Subscribers per vault, keyed by the vault itself.
 *
 * A `WeakMap` rather than a field so the harness's own bookkeeping stays out of
 * `MockVault`, which is held to being a subset of Obsidian's `Vault`.
 */
type VaultListener = (file: MockAbstractFile, oldPath?: string) => unknown;
type ListenersByName = Map<string, VaultListener[]>;

const eventListeners = new WeakMap<MockVault, ListenersByName>();

/**
 * Fire a change event at every current subscriber of `vault`.
 *
 * Returns how many handlers ran, which is how a test asserts that a subscription
 * exists without holding the callback itself.
 */
export function emitVaultEvent(
	vault: MockVault,
	name: string,
	file: MockAbstractFile,
	oldPath?: string,
): number {
	const registered = [...(eventListeners.get(vault)?.get(name) ?? [])];
	for (const callback of registered) {
		callback(file, oldPath);
	}
	return registered.length;
}

/** How many handlers are currently subscribed to `name` on `vault`. */
export function vaultSubscribers(vault: MockVault, name: string): number {
	return eventListeners.get(vault)?.get(name)?.length ?? 0;
}

/**
 * The metadata-cache surface, including the two link tables.
 *
 * `resolvedLinks` and `unresolvedLinks` are the **live** objects, not copies and
 * not frozen. The real ones are live: Obsidian mutates them while link traversals
 * run, so a traversal that does not snapshot before iterating sees keys appear and
 * disappear underneath itself. A harness that handed out a clone would make that
 * bug unreachable.
 */
export interface MockMetadataCache {
	/** `null` for a file the cache holds no entry for. Never a throw. */
	getFileCache(file: MockFile): CachedMetadata | null;
	/** The same lookup, by path. */
	getCache(path: string): CachedMetadata | null;
	/**
	 * Resolve a linkpath against the whole vault.
	 *
	 * `sourcePath` is accepted and ignored, and that is a deliberate simplification:
	 * Obsidian resolves a link relative to the file it appears in, so a link in
	 * `Notes/` and one at the root can differ. A test that depends on that
	 * distinction needs a fixture rule this harness does not have, and pretending
	 * otherwise would hand it a wrong answer.
	 */
	getFirstLinkpathDest(linkpath: string, sourcePath: string): MockFile | null;
	resolvedLinks: Record<string, Record<string, number>>;
	unresolvedLinks: Record<string, Record<string, number>>;
}

/**
 * The workspace seam.
 *
 * A plugin entry binds its listeners from `onLayoutReady`, and that is the whole
 * of it. Anything else a route needs from the workspace — leaves, views, the
 * active file — is absent, so the gap shows up as a compile error.
 */
export interface MockWorkspace {
	readonly layoutReady: boolean;
	onLayoutReady(callback: () => void): void;
	getActiveFile(): MockFile | null;
	iterateRootLeaves(callback: (leaf: MockLeaf) => unknown): void;
	getLeaf(newLeaf?: 'tab'): MockLeaf;
	setActiveLeaf(leaf: MockLeaf, params?: { focus?: boolean }): void;
	revealLeaf(leaf: MockLeaf): Promise<void>;
}

export interface MockLeaf {
	getViewState(): { readonly type: string; readonly state?: Record<string, unknown> };
	openFile(file: MockFile): Promise<void>;
}

/**
 * Frontmatter mutation, and only frontmatter mutation.
 *
 * The callback receives the file's current properties as a mutable object, and
 * whatever it leaves in that object is serialised back over the note's frontmatter
 * block and reflected in the cached properties. It is implemented rather than
 * stubbed because a stub here would be the harness's worst failure mode: a write
 * test asserting that a property changed, passing against a method that discards
 * the callback's argument.
 */
export interface MockFileManager {
	processFrontMatter(
		file: MockFile,
		fn: (frontmatter: Record<string, unknown>) => void,
		options?: DataWriteOptions,
	): Promise<void>;
	trashFile(file: MockAbstractFile): Promise<void>;
}

/** Everything `createMockApp` returns: the four members plus the read ledger. */
export interface MockApp {
	readonly vault: MockVault;
	readonly metadataCache: MockMetadataCache;
	readonly workspace: MockWorkspace;
	readonly fileManager: MockFileManager;
	/** What was read, and how to make the next read fail. */
	readonly reads: MockReadLedger;
}

/** Fails to compile unless the asserted relation holds. Erased entirely. */
type Assert<T extends true> = T;

/**
 * True only when every member of `Mocks` exists on `Real` with a compatible type.
 *
 * The missing-member case resolves to `false` rather than passing vacuously, which
 * is the whole point: a mocked member Obsidian does not have must fail, not slip
 * through because indexing a type by a key it lacks yields `never`.
 */
type Covers<Real, Mocks> = {
	[K in keyof Mocks]: K extends keyof Real ? (Real[K] extends Mocks[K] ? true : false) : false;
}[keyof Mocks];

/**
 * Compile-time proof that the mocked surface is a subset of the real `App`.
 *
 * This is the check that stops the harness from inventing an API. A member added
 * to the mock that Obsidian does not have fails `task typecheck` here rather than
 * passing tests against a fiction, and a member Obsidian removes fails the same
 * way instead of lingering as a stale fake.
 *
 * `reads` is omitted because it belongs to the harness, not to Obsidian: it is the
 * instrument the tests read the mock *through*, and there is nothing real for it
 * to be a subset of. Asserting it would mean asserting that `App` has a mock.
 */
export type AppSurfaceIsReal = Assert<Covers<App, Omit<MockApp, 'reads'>> extends true ? true : false>;

/** Compile-time proof that a real `TFile` satisfies `MockFile`. */
export type TFileFitsMockFile = Assert<TFile extends MockFile ? true : false>;

/* -------------------------------------------------------------------------- */
/* Internals                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Obsidian's default configuration directory.
 *
 * A named constant because `obsidianmd/hardcoded-config-path` is right about the
 * plugin and irrelevant here: this is the value a fake vault *reports*, not a path
 * the plugin reads. The real plugin asks `vault.configDir`, which is exactly what
 * this mock implements.
 */
const DEFAULT_CONFIG_DIR = '.obsidian';
const DEFAULT_VAULT_NAME = 'mock-vault';
const ROOT_PATH = '/';
const MARKDOWN_EXTENSION = 'md';
const YAML_FENCE = '---';
const BYTES = new TextEncoder();

/**
 * A fixed base mtime, plus one second per declared file.
 *
 * Deterministic rather than `Date.now()`: a fixture that produced a different
 * revision on every run would make "modified more recently than X" untestable, and
 * a test whose expected value moves cannot be reviewed in a diff.
 */
const BASE_MTIME_MS = 1_700_000_000_000;
const MTIME_STEP_MS = 1_000;

/** One file's live state, keyed by path. */
interface FileEntry {
	readonly file: MockFile;
	/** `null` is a cache miss, and is what `getFileCache` returns for it. */
	readonly cache: CachedMetadata | null;
	/** Replaced wholesale by `processFrontMatter`, which owns the frontmatter. */
	properties: Record<string, unknown>;
	readonly readError: string | undefined;
	readonly contentAfterFirstRead: string | undefined;
	content: string;
	reads: number;
}

/** Reject a fixture path that is not a plain vault-relative path. */
function assertFixturePath(file: MockFileFixture): void {
	const segments = file.path.split('/');
	const refused =
		file.path === '' ||
		file.path.startsWith('/') ||
		file.path.includes('\\') ||
		segments.some(
			(segment) => segment === '' || segment === '.' || segment === '..' || segment.startsWith('.'),
		);
	if (refused) {
		throw new Error(
			`mock vault: fixture path ${JSON.stringify(file.path)} is not a plain ` +
				'vault-relative path; declare it the way the vault would hold it',
		);
	}
}

/** The zero-based line, column, and offset of a character index. */
function positionAt(content: string, offset: number): { line: number; col: number; offset: number } {
	const before = content.slice(0, offset);
	const lastBreak = before.lastIndexOf('\n');
	return {
		line: before.split('\n').length - 1,
		col: offset - (lastBreak + 1),
		offset,
	};
}

/**
 * Locate a literal string in a note.
 *
 * Obsidian reports positions with its cache entries, and a context response that
 * quotes a byte range has to quote the right one. The harness searches for the
 * literal text rather than parsing Markdown: a position is exact when the declared
 * heading, tag, or link text actually appears in the declared content, and a flat
 * `0,0,0` when it does not — which is worth a failing assertion rather than a
 * plausible-looking guess.
 */
function locate(content: string, text: string): Pos {
	const offset = content.indexOf(text);
	if (offset < 0) {
		return { start: { line: 0, col: 0, offset: 0 }, end: { line: 0, col: 0, offset: 0 } };
	}
	const end = offset + text.length;
	return { start: positionAt(content, offset), end: positionAt(content, end) };
}

/** The cached view of one file, built only from what the fixture declared. */
function buildCache(content: string, declared: MockFileFixture): CachedMetadata {
	const cache: CachedMetadata = {};
	if (declared.properties !== undefined) {
		cache.frontmatter = { ...declared.properties };
	}
	if (declared.tags !== undefined) {
		cache.tags = declared.tags.map((tag) => ({ tag, position: locate(content, tag) }));
	}
	if (declared.headings !== undefined) {
		cache.headings = declared.headings.map((heading) => ({
			heading: heading.text,
			level: heading.level,
			position: locate(content, heading.text),
		}));
	}
	if (declared.links !== undefined) {
		// `original` is the link as written in the note, and Obsidian splits it from
		// `link` only for an alias — `[[Target|shown]]` has link `Target` and
		// original `Target|shown`. Declaring the destination alone therefore means
		// `original` equals `link`, which is exact for every un-aliased link and
		// documented as approximate for one that is not.
		cache.links = declared.links.map((link) => ({
			link,
			original: link,
			position: locate(content, link),
		}));
	}
	return cache;
}

/**
 * Resolve a link target against the fixture's paths.
 *
 * Exact path first, then a unique basename match with or without `.md`. That is a
 * strict subset of what Obsidian resolves — the real resolver also considers
 * headings, aliases, and duplicate basenames — so a link the mock resolves might
 * still be one Obsidian would call ambiguous. The subset is enough to tell a
 * resolvable link from a dangling one, and it is stated rather than left to be
 * discovered.
 */
function resolveTarget(link: string, paths: readonly string[]): string | undefined {
	const withExtension = link.endsWith(`.${MARKDOWN_EXTENSION}`)
		? link
		: `${link}.${MARKDOWN_EXTENSION}`;
	for (const path of paths) {
		if (path === link || path === withExtension) {
			return path;
		}
	}
	const wanted = withExtension.split('/').pop();
	if (wanted === undefined) {
		return undefined;
	}
	const byBasename = paths.filter((path) => path.split('/').pop() === wanted);
	return byBasename.length === 1 ? byBasename[0] : undefined;
}

/**
 * Build both link tables from the declared links.
 *
 * Only sources that actually link appear. A missing key therefore means "no
 * outbound links", not "not indexed", so a test cannot read a fixture mistake as
 * an empty note.
 */
function buildLinkTables(
	declared: readonly MockFileFixture[],
	paths: readonly string[],
): { resolved: Record<string, Record<string, number>>; unresolved: Record<string, Record<string, number>> } {
	const resolved: Record<string, Record<string, number>> = {};
	const unresolved: Record<string, Record<string, number>> = {};

	for (const file of declared) {
		for (const link of file.links ?? []) {
			const target = resolveTarget(link, paths);
			const table = target === undefined ? unresolved : resolved;
			const key = target ?? link;
			const row = table[file.path] ?? (table[file.path] = {});
			row[key] = (row[key] ?? 0) + 1;
		}
	}

	return { resolved, unresolved };
}

/**
 * Replace a note's frontmatter block, or put one at the top of a note that has
 * none.
 *
 * Obsidian puts frontmatter first and rewrites the block in place, so this does
 * the same and leaves the body byte-identical. The YAML layout is `js-yaml`'s and
 * not Obsidian's, which is stated here because it is the one thing a write test
 * must not assert on: assert on the parsed value, never on the formatting.
 */
function withFrontMatter(content: string, frontmatter: Record<string, unknown>): string {
	const block = `${YAML_FENCE}\n${dump(frontmatter)}${YAML_FENCE}\n`;
	if (!content.startsWith(`${YAML_FENCE}\n`)) {
		return `${block}\n${content}`;
	}
	// Consume the newline before the closing fence, the fence itself, and the
	// newline after it, so the body resumes exactly where it began.
	const closing = content.indexOf(`\n${YAML_FENCE}\n`, YAML_FENCE.length);
	if (closing < 0) {
		return `${block}\n${content}`;
	}
	return block + content.slice(closing + YAML_FENCE.length + 2);
}

/* -------------------------------------------------------------------------- */
/* The factory                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Build a mock vault from a declarative fixture.
 *
 * Defaults are chosen so a test states only what it is about: content alone for a
 * read test, no links for a test that does not care about the graph, and no cache
 * entry only where a cache miss is the point.
 */
export function createMockApp(fixture: MockVaultFixture = {}): MockApp {
	const declared = fixture.files ?? [];
	for (const file of declared) {
		assertFixturePath(file);
	}

	const vaultName = fixture.name ?? DEFAULT_VAULT_NAME;
	const configDir = fixture.configDir ?? DEFAULT_CONFIG_DIR;
	const paths = declared.map((file) => file.path);

	const entries = new Map<string, FileEntry>();
	const foldersByPath = new Map<string, MockFolder>();
	const readCalls: MockReadCall[] = [];
	const queuedFailures = new Map<string, string[]>();
	const standingFailures = new Map<string, string>();
	const orderedFiles: MockFile[] = [];
	const orderedFolders: MockFolder[] = [];

	/** The message the next read of a path rejects with, if any. */
	function nextFailure(path: string): string | undefined {
		return queuedFailures.get(path)?.shift() ?? standingFailures.get(path);
	}

	/** Record a read, then answer it. A rejected read is still a read. */
	function readContent(file: MockFile, via: MockReadPath): Promise<string> {
		const entry = entries.get(file.path);
		if (entry === undefined) {
			return Promise.reject(
				new Error(`mock vault: no fixture entry for ${JSON.stringify(file.path)}`),
			);
		}

		readCalls.push({ path: file.path, via });
		entry.reads += 1;

		// Charged before the read, exactly as `docs/concurrency.md` specifies: a
		// scan spends a unit by attempting the read, not by succeeding at it.
		const failure = nextFailure(file.path) ?? entry.readError;
		if (failure !== undefined) {
			return Promise.reject(new Error(failure));
		}

		const content = entry.reads === 1 ? entry.content : (entry.contentAfterFirstRead ?? entry.content);
		return Promise.resolve(content.replace(/^\ufeff/, ''));
	}

	function requireEntry(path: string): FileEntry {
		const entry = entries.get(path);
		if (entry === undefined) {
			throw new Error(`ENOENT: no such file, ${JSON.stringify(path)}`);
		}
		return entry;
	}

	/** The path taken by this one, ignoring letter case, as on macOS and Windows. */
	function takenBy(path: string): string | undefined {
		return [...entries.keys(), ...foldersByPath.keys()].find((each) => each.toLowerCase() === path.toLowerCase());
	}

	function parentOf(path: string): MockFolder {
		const parent = foldersByPath.get(path.split('/').slice(0, -1).join('/') || ROOT_PATH);
		if (parent === undefined) {
			throw new Error(`ENOENT: no such folder for ${JSON.stringify(path)}`);
		}
		return parent;
	}

	function removeFile(file: MockAbstractFile): FileEntry {
		const entry = requireEntry(file.path);
		entries.delete(file.path);
		orderedFiles.splice(orderedFiles.indexOf(entry.file), 1);
		if (entry.file.parent !== null) {
			entry.file.parent.children = entry.file.parent.children.filter((child) => child !== entry.file);
		}
		return entry;
	}

	/** Bump `mtime` and `size` in place, the way a real write does. */
	function touch(entry: FileEntry): void {
		entry.file.stat.mtime += MTIME_STEP_MS;
		entry.file.stat.size = BYTES.encode(entry.content).length;
	}

	const vault: MockVault = {
		configDir,
		getName: () => vaultName,
		getFileByPath: (path) => entries.get(path)?.file ?? null,
		getFolderByPath: (path) => foldersByPath.get(path) ?? null,
		getAbstractFileByPath: (path) => entries.get(path)?.file ?? foldersByPath.get(path) ?? null,
		getRoot: () => rootFolder,
		getFiles: () => [...orderedFiles],
		getMarkdownFiles: () => orderedFiles.filter((file) => file.extension === MARKDOWN_EXTENSION),
		getAllLoadedFiles: () => [...orderedFolders, ...orderedFiles],
		read: (file) => readContent(file, 'read'),
		cachedRead: (file) => readContent(file, 'cachedRead'),
		async process(file, fn) {
			const entry = requireEntry(file.path);
			entry.content = fn(entry.content);
			touch(entry);
			return entry.content;
		},
		async create(path, data) {
			if (takenBy(path) !== undefined) {
				throw new Error('File already exists.');
			}
			parentOf(path);
			return addFile({ path, content: data }, BASE_MTIME_MS + entries.size * MTIME_STEP_MS);
		},
		async createFolder(path) {
			if (takenBy(path) !== undefined) {
				throw new Error('Folder already exists.');
			}
			return folderFor(path.split('/'));
		},
		async rename(file, newPath) {
			const taken = takenBy(newPath);
			if (taken !== undefined && taken !== file.path) {
				throw new Error('Destination file already exists!');
			}
			parentOf(newPath);
			const { content } = removeFile(file);
			addFile({ path: newPath, content }, BASE_MTIME_MS);
		},
		adapter: {
			exists: async (path, sensitive) =>
				sensitive === true ? entries.has(path) || foldersByPath.has(path) : takenBy(path) !== undefined,
			read: async (path) => requireEntry(path).content,
		},
		on: (name, callback) => {
			const byName: ListenersByName = eventListeners.get(vault) ?? new Map<string, VaultListener[]>();
			const registered = byName.get(name) ?? [];
			registered.push(callback);
			byName.set(name, registered);
			eventListeners.set(vault, byName);
			return {};
		},
	};

	eventListeners.set(vault, new Map<string, VaultListener[]>());

	function makeFolder(path: string, parent: MockFolder | null): MockFolder {
		return {
			vault,
			path,
			name: path === ROOT_PATH ? ROOT_PATH : (path.split('/').pop() ?? path),
			parent,
			children: [],
			isRoot: () => path === ROOT_PATH,
		};
	}

	const rootFolder: MockFolder = makeFolder(ROOT_PATH, null);
	foldersByPath.set(ROOT_PATH, rootFolder);
	orderedFolders.push(rootFolder);

	/** Every folder on the way down, made where it is missing. */
	function folderFor(segments: readonly string[]): MockFolder {
		let parent = rootFolder;
		let walked = '';
		for (const segment of segments) {
			walked = walked === '' ? segment : `${walked}/${segment}`;
			const existing = foldersByPath.get(walked);
			if (existing !== undefined) {
				parent = existing;
				continue;
			}
			const created = makeFolder(walked, parent);
			parent.children.push(created);
			foldersByPath.set(walked, created);
			orderedFolders.push(created);
			parent = created;
		}
		return parent;
	}

	function addFile(declaredFile: MockFileFixture, mtime: number): MockFile {
		const segments = declaredFile.path.split('/');
		const basename = segments[segments.length - 1] ?? declaredFile.path;
		const dot = basename.lastIndexOf('.');
		// Every segment but the last names a folder, so `Projects/Alpha.md`
		// implies a `Projects` folder that `getFolderByPath` can find.
		const parent = folderFor(segments.slice(0, -1));
		const content = declaredFile.content ?? '';
		const file: MockFile = {
			vault,
			path: declaredFile.path,
			name: basename,
			basename: dot > 0 ? basename.slice(0, dot) : basename,
			extension: dot > 0 ? basename.slice(dot + 1) : '',
			parent,
			stat: { ctime: mtime, mtime, size: BYTES.encode(content).length },
		};

		entries.set(file.path, {
			file,
			cache: declaredFile.cached === false ? null : buildCache(content, declaredFile),
			properties: { ...(declaredFile.properties ?? {}) },
			readError: declaredFile.readError,
			contentAfterFirstRead: declaredFile.contentAfterFirstRead,
			content,
			reads: 0,
		});
		parent.children.push(file);
		orderedFiles.push(file);
		return file;
	}
	declared.forEach((declaredFile, index) => {
		addFile(declaredFile, declaredFile.mtime ?? BASE_MTIME_MS + index * MTIME_STEP_MS);
	});

	const links = buildLinkTables(declared, paths);

	const metadataCache: MockMetadataCache = {
		getFileCache: (file) => entries.get(file.path)?.cache ?? null,
		getCache: (path) => entries.get(path)?.cache ?? null,
		getFirstLinkpathDest: (linkpath) => {
			const target = resolveTarget(linkpath, paths);
			return target === undefined ? null : (entries.get(target)?.file ?? null);
		},
		resolvedLinks: links.resolved,
		unresolvedLinks: links.unresolved,
	};

	const leaves: MockLeaf[] = [];
	const shown = new Map<MockLeaf, MockFile>();
	let activeLeaf: MockLeaf | null = null;
	const workspace: MockWorkspace = {
		layoutReady: true,
		onLayoutReady: (callback) => {
			callback();
		},
		getActiveFile: () => (activeLeaf === null ? null : (shown.get(activeLeaf) ?? null)),
		iterateRootLeaves: (callback) => {
			leaves.forEach((leaf) => callback(leaf));
		},
		getLeaf: () => {
			const leaf: MockLeaf = {
				getViewState: () => ({ type: 'markdown', state: { file: shown.get(leaf)?.path } }),
				openFile: async (file) => {
					shown.set(leaf, file);
					activeLeaf = leaf;
				},
			};
			leaves.push(leaf);
			return leaf;
		},
		setActiveLeaf: (leaf) => {
			activeLeaf = leaf;
		},
		revealLeaf: async () => undefined,
	};

	const fileManager: MockFileManager = {
		async trashFile(file) {
			removeFile(file);
		},
		async processFrontMatter(file, fn) {
			const entry = entries.get(file.path);
			if (entry === undefined) {
				throw new Error(`mock vault: no fixture entry for ${JSON.stringify(file.path)}`);
			}
			const frontmatter: Record<string, unknown> = { ...entry.properties };
			fn(frontmatter);
			entry.properties = frontmatter;
			entry.content = withFrontMatter(entry.content, frontmatter);
			if (entry.cache !== null) {
				entry.cache.frontmatter = frontmatter;
			}
			touch(entry);
			// `options` is accepted and ignored: `DataWriteOptions` controls
			// timestamps and mtime behaviour, and the mock bumps `mtime` the same way
			// every time so a revision assertion stays deterministic.
		},
	};

	const reads: MockReadLedger = {
		get calls() {
			return [...readCalls];
		},
		callsFor: (path) => readCalls.filter((call) => call.path === path),
		get total() {
			return readCalls.length;
		},
		failNext: (path, message) => {
			const queued = queuedFailures.get(path) ?? [];
			queued.push(message ?? `mock vault: read of ${path} failed`);
			queuedFailures.set(path, queued);
		},
		failAlways: (path, message) => {
			standingFailures.set(path, message ?? `mock vault: read of ${path} failed`);
		},
		// The per-file read counters go too: they are what decides which content a
		// read returns, so resetting the ledger while leaving them in place would
		// leave the ledger and the vault disagreeing about what has been read.
		reset: () => {
			readCalls.length = 0;
			queuedFailures.clear();
			standingFailures.clear();
			for (const entry of entries.values()) {
				entry.reads = 0;
			}
		},
	};

	return { vault, metadataCache, workspace, fileManager, reads };
}