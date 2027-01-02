/**
 * The vault read ports, and the structural types they are declared in terms of.
 *
 * ## Why the port declares its own types
 *
 * `TAbstractFile` declares `vault: Vault` — a back-reference to the whole class.
 * A mock file therefore cannot honestly be a `TFile`: filling that field would
 * mean implementing every write method and a `DataAdapter`, thirty members of
 * untested fake, which is the reference project's mistake rather than a solution.
 * (`tests/mocks/obsidian.ts` says so in its own header and proves the relation with
 * `TFileFitsMockFile`.)
 *
 * So a port whose signatures name `TFile` **cannot accept the mock harness**, and
 * naming `TFile` in `src/core/` would import `obsidian` and break the invariant
 * that makes the core testable without a runtime at all. The port therefore
 * declares its own structural types — exactly as `DependencyProbe` declares its
 * own `DependencyStatus` rather than reusing Obsidian's
 * (`src/core/dependencies.ts`). The trade has been made once here already; this is
 * the second instance, not a new one.
 *
 * ## Narrow, not mirroring
 *
 * These are not mirrors of the Obsidian classes. They carry the fields a service
 * actually reads and nothing else:
 *
 * - `VaultFile` has `mtime` and `size` **flat**, not a `stat`. `FileStats` also
 *   carries `ctime`, which nothing in the read path reads, and mirroring it would
 *   both widen the contract and make a caller's `VaultFile` mutable-by-alias with a
 *   live Obsidian object.
 * - A real `TFile` therefore does **not** satisfy `VaultFile`; the adapter in
 *   `src/integrations/obsidian-vault.ts` projects one into the other. That is the
 *   projection being a deliberate, tested boundary, not an accident of typing.
 * - `parent` is typed as `VaultFolder | null` rather than as a generic node union.
 *   A read needs a parent to report a folder name and a path prefix; it needs
 *   nothing else about a folder, so `children` and `isRoot()` are absent and a
 *   traversal through them is a compile error.
 *
 * `src/integrations/obsidian-vault.ts` holds the compile-time proof that the two
 * sides differ in exactly the two members a service never reads, and
 * `tests/unit/vault-ports.test.ts` holds the same proof for the mock's types. If
 * Obsidian adds a field to `TFile`, both assertions fail and somebody has to
 * decide whether the port needs it — which is the intended moment.
 *
 * ## The snapshot this port is shaped around
 *
 * `docs/internal/concurrency.md`, "Snapshot consistency": content and structure in one
 * response must come from the same revision of the file. Two consequences run
 * through every signature below.
 *
 * 1. **Structure is parsed from the bytes `read` returns**, never from
 *    `getFileCache`, because those two Obsidian calls are not atomic. The port
 *    therefore makes no promise that a cache entry and a read agree — it could
 *    not, and pretending otherwise would be the bug. See `src/core/vault/markdown.ts`,
 *    which is the implementation of the guarantee.
 * 2. **`linkSnapshot` returns a copy.** `metadataCache.resolvedLinks` is a live
 *    object that Obsidian mutates while link traversals run, and Obsidian exposes
 *    no backlink helper, so a graph query is built by iterating it. Handing that
 *    object out would let a traversal watch keys appear and disappear underneath
 *    itself. The copy is deep-frozen so a consumer cannot mutate the snapshot back
 *    into the live map.
 *
 * The cache is still worth a port — it is a zero-read pre-filter and the whole-vault
 * graph — so it is declared for **graph and pre-filter work only**, and
 * `docs/internal/concurrency.md`'s bounded staleness is the deal. `getStructure` returns
 * `null` for a miss rather than throwing, so "no entry" is observable instead of
 * assumed.
 *
 * This module imports nothing from `obsidian`, so it is testable without a
 * runtime.
 */

/* ------------------------------------------------------------------------- *
 * Structural types
 * ------------------------------------------------------------------------- */

/**
 * A folder, as a read uses one.
 *
 * `path` is the reason this exists at all: a folder path is what
 * `isWithinPrefix` in `src/core/vault/paths.ts` compares against, and the root
 * folder's path is `/` in Obsidian rather than the empty string. A caller must not
 * have to know that, so `getFolderPath` normalises it.
 */
export interface VaultFolder {
	/** Vault-relative path. The root folder's is `/`; see `getFolderPath`. */
	readonly path: string;
	/** The folder's own name. The root folder's is `/`. */
	readonly name: string;
	/**
	 * The enclosing folder's path, or `null` for the root.
	 *
	 * **A path, not a `VaultFolder`** — `docs/internal/audit-obsidian-api.md` OBS-API-007. This was
	 * the enclosing folder as another projected object, recursing to the root, so every
	 * `fileOf` allocated one object per level: on a 5,000-note vault three deep that is
	 * ~15,000 objects per request, none of them shared. Nothing read any of it — `path`
	 * already carries the whole chain — so the field was cost without a caller.
	 */
	readonly parentPath: string | null;
}

/**
 * A file, as a read uses one.
 *
 * Every field here is read by something in the read path, and nothing else is
 * offered. See the module header for why `mtime` and `size` are flat and why a
 * real `TFile` does not satisfy this type.
 *
 * `mtime` and `size` come from `stat` at projection time and are a snapshot of
 * *that instant*. They are for reporting and for coarse pre-filtering; they are
 * never a write precondition, because docs/internal/concurrency.md requires revisions to
 * come from content — see `src/core/vault/revision.ts`.
 */
export interface VaultFile {
	/** Vault-relative path, forward-slashed, exactly as the vault holds it. */
	readonly path: string;
	/** File name including the extension. */
	readonly name: string;
	/** File name without the extension. */
	readonly basename: string;
	/** Lower-case extension without the dot. Empty for a dotless file. */
	readonly extension: string;
	/** Last modification, epoch milliseconds, as `stat.mtime` held it. */
	readonly mtime: number;
	/** Size on disk in bytes, as `stat.size` held it. */
	readonly size: number;
	/** Enclosing folder, or `null` for a file at the vault root. */
	readonly parent: VaultFolder | null;
}

/** One heading as the metadata cache holds it. */
export interface CachedHeading {
	readonly text: string;
	/** 1 to 6. */
	readonly level: number;
}

/** One outbound link as the metadata cache holds it. */
export interface CachedLink {
	/** The destination as written, without the brackets and without the alias. */
	readonly link: string;
	/** The link text exactly as the note wrote it, alias included. */
	readonly original: string;
}

/**
 * The parts of a metadata-cache entry a graph or pre-filter query reads.
 *
 * ## Why `properties` values are `unknown`
 *
 * `CachedMetadata.frontmatter` is declared `FrontMatterCache`, and
 * `FrontMatterCache` is declared `Record<string, any>` in `obsidian.d.ts`. Typing
 * the values here as `string`, or as a bag of typed properties, would be a claim
 * about a third party's index with nothing behind it — and `any` has no guard
 * rails at all, so the first mistyped read would compile and return nonsense.
 *
 * `unknown` says the value came from outside, which is true, and points at the
 * narrowers below. Every consumer of a property in this API narrows at the
 * boundary; `propertyString` and its siblings are that boundary, and they serve
 * the parsed form from `src/core/vault/markdown.ts` too, so the two sources cannot
 * disagree about what a narrowing means.
 */
export interface CachedStructure {
	/** Frontmatter properties, values untrusted. See the note above. */
	readonly properties: Readonly<Record<string, unknown>>;
	/**
	 * Every tag of the note, from its properties and its text, **including** the leading `#`,
	 * which is `TagCache.tag`'s own convention and matches what `readInlineTags` returns.
	 */
	readonly tags: readonly string[];
	readonly headings: readonly CachedHeading[];
	/** Outbound links as written. Resolution is a separate, vault-wide question. */
	readonly links: readonly CachedLink[];
}

/** An empty structure, for a file that has none. Never for a cache miss. */
export const EMPTY_STRUCTURE: CachedStructure = Object.freeze({
	properties: Object.freeze({}),
	tags: Object.freeze([]),
	headings: Object.freeze([]),
	links: Object.freeze([]),
});

/* ------------------------------------------------------------------------- *
 * The link graph
 * ------------------------------------------------------------------------- */

/**
 * One row of a link table: destination (or link text) to occurrence count.
 *
 * Indexed access yields `number | undefined` under `noUncheckedIndexedAccess`, which
 * is correct: a destination that is not a key was not linked.
 */
export interface LinkCounts {
	readonly [target: string]: number;
}

/** A whole link table: source path to its row. */
export interface LinkTable {
	readonly [source: string]: LinkCounts;
}

/**
 * A frozen copy of both link tables, taken at one instant.
 *
 * `resolved` keys are source paths and values are rows keyed by destination path;
 * `unresolved` keys are source paths and values are rows keyed by the link text
 * that could not be resolved. That asymmetry is Obsidian's, and it is why
 * `unresolved` is a first-class result in docs/internal/api-contract.md rather than an
 * afterthought: a broken reference is frequently exactly what an agent is looking
 * for.
 */
export interface LinkSnapshot {
	readonly resolved: LinkTable;
	readonly unresolved: LinkTable;
}

const EMPTY_TABLE: LinkTable = Object.freeze({});

/** A snapshot of a vault with no links at all. */
export const EMPTY_LINK_SNAPSHOT: LinkSnapshot = Object.freeze({
	resolved: EMPTY_TABLE,
	unresolved: EMPTY_TABLE,
});

/**
 * Deep-copy and freeze one link table.
 *
 * `Object.freeze` is shallow, and a frozen outer object whose rows are still live
 * would be worse than no copy: it would look protected. Every row is copied and
 * frozen too, so the snapshot cannot be mutated back into the live map by accident
 * or by a well-meaning caller.
 *
 * shortcut: that copy is O(sources x links) on every request that touches the graph --
 * `GET /v1/note` included, since it reports link counts -- so on a large vault one read
 * pays for the whole graph. `docs/internal/audit-obsidian-api.md` OBS-API-006. Lazy per-row getters
 * were built and **rejected**: they are O(sources) and read correctly, but a row mutated
 * between the snapshot and the read would reach the response, and
 * `tests/unit/vault-ports.test.ts` ("is independent of the live resolvedLinks object") is
 * what says that must not happen. Priority 1 here is that one response cannot show two
 * answers, and a fresher row is exactly the shape of that bug. What bounds the exposure is
 * A13's in-flight cap, which limits how many such copies run at once. To upgrade: give the
 * note routes a single-row read that needs no snapshot, so only the two walk routes pay for
 * the graph -- a new port method rather than a lazy getter, and the honest shape of the fix.
 */
function freezeTable(source: Record<string, Record<string, number>>): LinkTable {
	const table: Record<string, Readonly<Record<string, number>>> = {};
	for (const [key, row] of Object.entries(source)) {
		table[key] = Object.freeze({ ...row });
	}
	return Object.freeze(table);
}

/**
 * Build a snapshot from two live tables.
 *
 * Exported so the integration adapter does the copying itself rather than merely
 * calling `Object.freeze` on the live object, and so a test can build one from a
 * literal without a vault.
 */
export function linkSnapshot(
	resolved: Record<string, Record<string, number>>,
	unresolved: Record<string, Record<string, number>>,
): LinkSnapshot {
	return Object.freeze({
		resolved: freezeTable(resolved),
		unresolved: freezeTable(unresolved),
	});
}

/**
 * The row for one source path, or `undefined` when it has none.
 *
 * A missing key means "no links recorded", which is different from "count zero"
 * and is why the return is `undefined` rather than an empty row. Callers that need
 * an empty row get `Object.freeze({})` from `EMPTY_TABLE`.
 */
export function linksFrom(table: LinkTable, sourcePath: string): LinkCounts | undefined {
	return table[sourcePath];
}

/** Sources that appear in `resolved`, sorted, so a response is reproducible. */
export function linkedSources(table: LinkTable): readonly string[] {
	return Object.keys(table).sort();
}

/* ------------------------------------------------------------------------- *
 * The ports
 * ------------------------------------------------------------------------- */

/**
 * Reading file bytes and locating files.
 *
 * Paths arrive here **already validated**: every caller path has been through
 * `normalizeVaultPath` in `src/core/vault/paths.ts` first. The port does not
 * re-apply the policy, because a second policy is a second set of rules and the
 * security boundary belongs to exactly one file.
 */
export interface VaultReader {
	/**
	 * Resolve a normalised vault-relative path to a file, or `null` when there is no
	 * such file.
	 *
	 * `null` rather than a throw: a lookup that finds nothing is an ordinary answer,
	 * and the route layer decides whether it is a `NOTE_NOT_FOUND` error or a
	 * legitimate absence. Async because the implementation is allowed to be, and a
	 * port that returns `T | null` synchronously today would otherwise be a breaking
	 * change to every caller when it stops being synchronous.
	 */
	getFile(path: string): Promise<VaultFile | null>;

	/**
	 * Every markdown file in the vault, in the vault's own order.
	 *
	 * A list, not an iterator: a caller must be able to size it before deciding what
	 * to read, because `LIMITS.max_files_per_request` is charged per file considered
	 * and a scan that starts without knowing the population cannot report
	 * `meta.scan.files_considered` honestly.
	 *
	 * **Reads no bytes.** Listing is a metadata operation, which is what makes
	 * pre-filtering free (`docs/internal/concurrency.md`, "Pre-filter before reading
	 * anything").
	 */
	listMarkdownFiles(): Promise<readonly VaultFile[]>;

	/**
	 * The UTF-8 text of one file, with the stat that describes those bytes.
	 *
	 * The single source of content truth, and the only call a note read charges a
	 * read budget for. Everything structural about the note is parsed from this
	 * string, so a response built from it is internally consistent by construction.
	 *
	 * ## Why `mtime` and `size` come back with the content
	 *
	 * They could be read separately from `getFile`, and that is the trap. A `stat`
	 * taken before the read describes the file *as it was*, and a note can change in
	 * between — so a response carrying `size: 412` next to 430 bytes of content is
	 * arithmetically self-contradictory and an agent has no way to tell which is right.
	 *
	 * The snapshot guarantee in docs/internal/concurrency.md covers content and structure
	 * because those are what an agent edits against. Carrying a stat from a different
	 * instant quietly reopens the same hole one field over, so the stat travels with
	 * the bytes it describes rather than being fetched beside them.
	 *
	 * A caller that genuinely wants a *pre-read* stat — to detect that a file changed
	 * during a read — wants `getFile` and `read` separately, and that remains possible.
	 *
	 * @throws ApiError `NOTE_NOT_FOUND` when the path names nothing, `INTERNAL_ERROR`
	 * for any failure to read. The adapter maps an Obsidian exception to a stable
	 * code here rather than letting a raw third-party message escape: see
	 * docs/internal/security.md, "Error hygiene".
	 */
	read(path: string): Promise<FileSnapshot>;
}

/**
 * One read, and the stat that describes exactly those bytes.
 *
 * Not a convenience wrapper around `getFile` plus `read`: doing that is precisely the
 * two-call shape that can straddle a write. The implementation reads the bytes and then
 * stats, so the stat is at least as new as the content — never older, which is the
 * direction that produces a contradiction rather than a stale-but-consistent answer.
 */
export interface FileSnapshot {
	readonly content: string;
	readonly mtime: number;
	readonly size: number;
}

/**
 * Whole-vault graph queries and pre-filtering.
 *
 * Everything here is cache-backed and therefore eventually consistent, which
 * docs/internal/concurrency.md accepts as a bounded, declared staleness because the
 * whole-vault view is the point. It is deliberately **not** to be used for the
 * structure of a note being read.
 */
export interface StructureReader {
	/**
	 * The cached structure for one path, or `null` when the cache holds no entry.
	 *
	 * A miss is a real state for a real file — Obsidian has not indexed it yet — so
	 * it is returned rather than thrown and never silently substituted with a
	 * parsed-from-nothing guess. The mock harness models exactly this case
	 * (`cached: false`), which is what makes it testable.
	 */
	getStructure(path: string): Promise<CachedStructure | null>;

	/**
	 * Resolve a link target as written, relative to a source path, or `null`.
	 *
	 * `sourcePath` is required and load-bearing: Obsidian resolves a link relative to
	 * the file it appears in, so `[[Beta]]` in `Notes/` and at the root can name two
	 * different notes. Dropping the argument would make a caller silently assume the
	 * root.
	 */
	resolveLink(linkpath: string, sourcePath: string): Promise<VaultFile | null>;

	/**
	 * A frozen snapshot of both link tables, taken at the moment of the call.
	 *
	 * Never the live `metadataCache.resolvedLinks`, which Obsidian mutates during
	 * link resolution and exposes no backlink helper for. See the module header.
	 */
	linkSnapshot(): Promise<LinkSnapshot>;
}

/**
 * Both read ports, as one injectable pair.
 *
 * Grouped because a note read needs both and threading two arguments through every
 * service signature is noise, and because it makes the *only* thing this layer can
 * reach into the vault explicit at a glance: reading files and asking the index.
 * Writing is a separate port that does not exist yet, so nothing here can be
 * mistaken for a write capability.
 */
/**
 * Changing notes. Separate from `VaultPorts`, so a read path cannot reach it.
 *
 * Each call either changes one note or throws. `REVISION_CONFLICT` means nothing was touched; after any
 * other error the caller must look at the note with `revisionAt` to learn what happened.
 */
export interface VaultWriter {
	/** Replace the text of a note in one step. `change` must be synchronous, and throwing from it writes nothing. */
	edit(path: string, change: (current: string) => string): Promise<void>;
	create(path: string, text: string): Promise<void>;
	move(path: string, to: string): Promise<void>;
	/** Move a note to the trash the user chose in Obsidian. */
	trash(path: string): Promise<void>;
	/** The revision on disk now, not from any cache. Null when there is no such note. */
	revisionAt(path: string): Promise<string | null>;
}

/** One thing directly inside a folder. */
export type FolderEntry =
	| { readonly kind: 'folder'; readonly path: string; readonly name: string; readonly notes: number }
	| { readonly kind: 'file'; readonly path: string; readonly name: string; readonly size: number; readonly mtime: number };

export interface DailyNote {
	/** The day it is for, as `YYYY-MM-DD`. */
	readonly date: string;
	readonly path: string;
	readonly template: string | null;
}

/** What only the running app knows: folders, the Daily notes settings, and what is open. */
export interface AppPort {
	/** The direct children of a folder, `''` being the vault itself. Null when there is no such folder. */
	listFolder(path: string): readonly FolderEntry[] | null;
	/** Null when the core Daily notes plugin is off. `date` null is today, and `undefined` comes back for a day that does not exist. */
	dailyNote(date: string | null): DailyNote | null | undefined;
	openNotes(): { readonly active: string | null; readonly open: readonly string[] };
	/** Show a file, in the tab that already has it or in a new one. False when there is no such file. */
	show(path: string): Promise<boolean>;
}

/** The user's template plugin. */
export interface TemplatePort {
	/** Where templates are kept. Null when none is set. */
	folder(): string | null;
	/** The text a template gives for a note at `path`. Writes nothing. `answers` are by question. */
	render(template: string, path: string, answers: Readonly<Record<string, string>>): Promise<string>;
}

/** One note or one section of it, as the semantic index knows it. */
export interface SemanticHit {
	readonly path: string;
	/** First line of the section, counted from 1. Null for the whole note. */
	readonly line: number | null;
	readonly score: number;
	/** When the version that was indexed was written. Null when it is known to be out of date. */
	readonly indexedMtime: number | null;
}

export interface SemanticPort {
	nearest(
		to: { readonly query: string } | { readonly path: string },
		options: { readonly prefix: string; readonly limit: number; readonly yieldToEventLoop: () => Promise<void> },
	): Promise<{ readonly hits: readonly SemanticHit[]; readonly indexed: (path: string) => boolean }>;
}

/** What Dataview found, as plain JSON values. The first column is the note, or the group. */
export interface DataviewTable {
	readonly columns: readonly string[];
	readonly rows: readonly (readonly unknown[])[];
}

/** Why there is no table. Never Dataview's own text, except as `cause`, which is for the user's log. */
export type DataviewFailure =
	| { readonly kind: 'unreadable'; readonly line: number | null; readonly column: number | null }
	| { readonly kind: 'every_row_failed'; readonly step: string }
	| { readonly kind: 'refused'; readonly cause: string };

/** The user's Dataview plugin. Every call throws `INTEGRATION_UNAVAILABLE` while it cannot answer. */
export interface DataviewPort {
	/** False during its first pass over the vault, and for good when one read failed in that pass. So it does not mean that an answer is wrong. */
	finishedFirstPass(): boolean;
	/** Which of these files Dataview has not read since they last changed. */
	behind(files: readonly VaultFile[]): readonly VaultFile[];
	/** Goes up with every note Dataview reads. */
	revision(): string;
	/** Run a query and convert at most `limit` rows. */
	run(query: string, limit: number): Promise<DataviewTable | DataviewFailure>;
}

export interface VaultPorts {
	readonly files: VaultReader;
	readonly structure: StructureReader;
}

/* ------------------------------------------------------------------------- *
 * Boundary narrowers
 * ------------------------------------------------------------------------- */

/**
 * The narrowers every property value goes through.
 *
 * `unknown` is not a style choice at the boundary; it is the only honest type for
 * a value that came out of `Record<string, any>`. These four functions are the
 * whole narrowing policy, in one place, so a caller cannot pick its own idea of
 * what a number is.
 *
 * `undefined` rather than `null` for "absent": a property that is missing and a
 * property that is empty are both ordinary answers, and neither is a value a caller
 * should have to distinguish from the other by checking for null.
 */

/** A string property, or `undefined` if it is absent or not a string. */
export function propertyString(properties: Readonly<Record<string, unknown>>, key: string): string | undefined {
	const value = properties[key];
	return typeof value === 'string' ? value : undefined;
}

/** A number property, or `undefined`. Numeric strings are *not* coerced. */
export function propertyNumber(properties: Readonly<Record<string, unknown>>, key: string): number | undefined {
	const value = properties[key];
	// `NaN` is a number and is refused: `NaN !== NaN` would make a stored NaN
	// compare unequal to itself, which is a silent wrong answer in any filter built
	// on this.
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** A boolean property, or `undefined`. The strings `"true"` and `"false"` are not. */
export function propertyBoolean(
	properties: Readonly<Record<string, unknown>>,
	key: string,
): boolean | undefined {
	const value = properties[key];
	return typeof value === 'boolean' ? value : undefined;
}

/** A property's name as the note spells it, or null. An accent may be stored in another way than it was asked for; the exact spelling comes first. */
export function heldName(properties: Readonly<Record<string, unknown>>, name: string): string | null {
	if (Object.hasOwn(properties, name)) {
		return name;
	}
	const wanted = name.normalize('NFC');
	return Object.keys(properties).find((held) => held.normalize('NFC') === wanted) ?? null;
}

/**
 * A list-of-strings property, or an empty list.
 *
 * Obsidian's own `tags` property is a comma-separated **string** when written that
 * way and a real list when written as YAML, so both are accepted and both are
 * split the way a reader expects. An empty list is the honest answer for "not a
 * list": it never claims a value is present, and `length === 0` is unambiguous.
 *
 * Entries are trimmed and empties dropped, so `"a, , b"` yields `['a', 'b']` rather
 * than a three-element list whose middle entry is whitespace.
 */
export function propertyStringList(
	properties: Readonly<Record<string, unknown>>,
	key: string,
): readonly string[] {
	const value = properties[key];

	if (Array.isArray(value)) {
		return Object.freeze(
			value
				.filter((entry): entry is string => typeof entry === 'string')
				.map((entry) => entry.trim())
				.filter((entry) => entry.length > 0),
		);
	}

	if (typeof value !== 'string') {
		return Object.freeze([]);
	}

	return Object.freeze(
		value
			.split(',')
			.map((entry) => entry.trim())
			.filter((entry) => entry.length > 0),
	);
}

/* ------------------------------------------------------------------------- *
 * Path helpers over the structural types
 * ------------------------------------------------------------------------- */

/** The vault's root path as Obsidian reports it, which is not the empty string. */
export const ROOT_FOLDER_PATH = '/';

/**
 * A folder's vault-relative path, with the root normalised to the empty string.
 *
 * Obsidian's root folder has path `/`, which is neither the empty string nor a
 * vault-relative path the path policy would accept. A caller comparing a folder
 * path with `isWithinPrefix` needs one form, and the empty prefix is the one whose
 * documented behaviour is "matches everything" — so the root maps onto it rather
 * than onto a sentinel a caller has to remember.
 */
export function folderPath(folder: VaultFolder | null): string {
	if (folder === null || folder.path === ROOT_FOLDER_PATH) {
		return '';
	}
	return folder.path;
}
