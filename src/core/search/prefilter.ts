/**
 * The pre-filter: narrow the candidate set **before a byte is read**.
 *
 * ## The single highest-value control in this project, and it costs nothing
 *
 * Obsidian has no `Vault.search()` method. `prepareSimpleSearch` is a pure function
 * applied to a string, so obtaining the string *is* the search — a lexical search is a
 * bulk read wearing a different hat. Ten agents searching a 5,000-note vault is up to
 * 50,000 file reads on the single event loop the user is typing in
 * (docs/internal/concurrency.md, "Read costs are wildly uneven").
 *
 * The metadata cache is already built and in memory, and path prefix, tag, property,
 * and modification time can all narrow the candidate set with **zero file reads**. A
 * `path_prefix=Projects/` or `tags=[project/obsidian]` filter can turn 5,000 candidates
 * into a few dozen at no I/O cost at all. That is why this module exists and why it runs
 * before anything else in `searchText`.
 *
 * ## The staleness is declared, not hidden
 *
 * The cache is eventually consistent. A file whose frontmatter changed moments ago may
 * still carry its old value here, so a property or tag filter **can miss a file that
 * exists and should have matched**. This module cannot fix that, and does not pretend
 * to: `searchText` reports `meta.scan.pre_filter_stale` whenever a cache-backed narrower
 * ran, and `meta.scan.unindexed` counts the candidates the cache held no entry for at
 * all. An agent needing exactness drops the filters — every file then becomes a
 * candidate — or reads the note directly. Bounded documented staleness is preferable to
 * silent wrongness (docs/internal/concurrency.md, "Pre-filter before reading anything").
 *
 * **A cache miss is an exclusion, not a guess.** The question this module would otherwise
 * have to invent is whether a missing cache entry means "no tags" or "unknown": the
 * candidate is being tested for the *absence* of a tag or property, and a miss is the
 * same answer as an empty entry. So an unindexed candidate is excluded and counted — never
 * read speculatively, and never reported as a match it might not be.
 *
 * Stated here rather than by appeal to `structureOrEmpty`, which
 * `docs/internal/audit-obsidian-api.md` OBS-API-005 found has no caller anywhere: the rule is the
 * `cached === null` branch below, and that is where a reader should look for it.
 *
 * ## The path prefix needs the normal form, so it is required here too
 *
 * `isWithinPrefix` takes a `PathNormaliser` and refuses to default one, because both
 * sides are compared against `TFile.path` and a decomposed prefix against a composed
 * listing matches nothing — a systematically wrong answer rather than a build failure.
 * So `PreFilterInput.normalise` is **required**, and `searchText` passes the one
 * normaliser it was composed with to both `createFilters` and `preFilter`. There is no
 * default and no identity fallback anywhere in this file: choosing which normal form is
 * in force is a decision, and the two places that need it get the same one.
 *
 * ## Tags match on segment boundaries, hierarchically
 *
 * REPORTED: docs/internal/search.md specifies `tags` as a filter and never says whether
 * `tags: ["project"]` is expected to match `#project/obsidian`. This module answers
 * **yes**, on a segment boundary, for the reason `isWithinPrefix` compares folders
 * segment-wise: a tag hierarchy is not a string prefix, so `#projectile` is not a child
 * of `#project` and asking for `#project` must not return it. Exact equality only would
 * silently return nothing for the most ordinary tag query in a vault that uses nested
 * tags. Metadata search returns each result's own tags, so an agent can always check
 * which tag actually matched.
 *
 * Cached tags carry their leading `#` (`TagCache.tag`'s own convention) and a caller
 * writes `project/obsidian` without one. `normaliseTag` accepts either spelling and
 * yields the cache form, so a caller is never punished for reading docs/internal/search.md's
 * example literally.
 *
 * ## This module imports nothing from `obsidian` and reads no bytes
 *
 * Every question here is an index question: `listMarkdownFiles()` is an in-memory
 * listing and `getStructure()` is a cache read. Neither is charged against the
 * file-read budget, and `tests/unit/search-prefilter.test.ts` asserts the mock's read
 * ledger is untouched after a filter that matched nothing.
 */

import { isWithinPrefix, type PathNormaliser } from '../vault/paths.js';
import type { ScanReadBudget } from './scan.js';
import {
	heldName,
	propertyStringList,
	type CachedStructure,
	type StructureReader,
	type VaultFile,
} from '../vault/ports.js';

/* ------------------------------------------------------------------------- *
 * The filter
 * ------------------------------------------------------------------------- */

/**
 * One property a caller asked to narrow on.
 *
 * `equals` is `unknown` rather than `string` because it arrived in a request body, and
 * because `ports.ts` is explicit that a cached property value is `unknown`: typing the
 * comparison as a string would be a claim about a third party's index with nothing behind
 * it. Narrowing happens in `propertyMatches`, through the same `ports.ts` narrowers every
 * other consumer of a cached property uses.
 */
export interface PropertyFilter {
	readonly name: string;
	readonly equals: unknown;
}

/**
 * The caller's narrowing, already normalised.
 *
 * Built by `createFilters` and never assembled by hand: `path_prefix` and `tags` both
 * need normalising before they can be compared, and a hand-assembled `SearchFilters`
 * carrying a raw `"Projects/"` prefix would compare in a different form from the vault.
 */
export interface SearchFilters {
	/**
	 * Vault-relative prefix in the delegated normal form. `''` is the vault root, which
	 * matches everything — the documented "drop the filters for exactness" case.
	 */
	readonly pathPrefix: string;
	/** Tags in cache form, leading `#` included. Empty means "no tag narrowing". */
	readonly tags: readonly string[];
	/** Properties the caller asked to narrow on. Empty means "no property narrowing". */
	readonly properties: readonly PropertyFilter[];
	/**
	 * Epoch milliseconds; a candidate must have been modified **at or after** it.
	 *
	 * Epoch milliseconds rather than the ISO string docs/internal/search.md's example shows,
	 * because this is a comparison and not a serialised field: an adapter narrows the
	 * wire string to a number, and core holds no date-format opinion. The bound comes
	 * from `VaultFile.mtime`, which `ports.ts` itself calls "for reporting and for coarse
	 * pre-filtering".
	 */
	readonly modifiedAfter: number | null;
}

/** What a caller supplies, before normalisation. Every member optional. */
export interface SearchFilterInput {
	readonly path_prefix?: string;
	readonly tags?: readonly string[];
	readonly properties?: Readonly<Record<string, unknown>>;
	readonly modified_after?: number;
}

/** Filters that narrow nothing, so every markdown file is a candidate. */
export const NO_FILTERS: SearchFilters = Object.freeze({
	pathPrefix: '',
	tags: Object.freeze([]),
	properties: Object.freeze([]),
	modifiedAfter: null,
});

/** What the pre-filter was given. `undefined` is the same as no filters at all. */
export type SearchFiltersInput = SearchFilterInput | undefined;

/**
 * Normalise caller filters into the form every comparison below can trust.
 *
 * Four normalisations, each of which would otherwise be a quiet wrong answer:
 *
 * 1. **The prefix goes through the delegated normal form.** It is compared against
 *    `TFile.path`, so a decomposed caller prefix would match nothing at all.
 * 2. **Tags gain their `#`.** The cache stores `#project/obsidian`; a caller writes
 *    `project/obsidian`. Either spelling is accepted and neither caller is told they got
 *    it wrong.
 * 3. **Property names are sorted and values kept `unknown`.** Sorting is what makes two
 *    requests naming the same properties in a different order produce the same cache key;
 *    without it the shared result cache would miss most of the overlapping questions it
 *    exists for. The values are carried untyped and narrowed at the comparison, per
 *    `ports.ts`.
 * 4. **`modified_after` is kept as a number or dropped.** A non-finite one narrows
 *    nothing, because a comparison against `NaN` is false for every candidate and would
 *    narrow the search to nothing while appearing to have been applied.
 */
export function createFilters(input: SearchFiltersInput, normalise: PathNormaliser): SearchFilters {
	if (input === undefined) {
		return NO_FILTERS;
	}

	const declared = input.properties ?? {};
	const properties: PropertyFilter[] = Object.keys(declared)
		.sort()
		.map((name) => ({ name, equals: declared[name] }));

	return Object.freeze({
		pathPrefix: normalise(input.path_prefix ?? ''),
		tags: Object.freeze(
			(input.tags ?? []).map(normaliseTag).filter((tag) => tag.length > 0),
		),
		properties: Object.freeze(properties),
		modifiedAfter:
			typeof input.modified_after === 'number' && Number.isFinite(input.modified_after)
				? input.modified_after
				: null,
	});
}

/**
 * A tag in the form the metadata cache holds.
 *
 * Trims, then adds a leading `#` when there is none. A tag that is only whitespace
 * becomes `''` and `createFilters` drops it, because an empty filter term would either
 * match every note or none and neither is what a caller writing `" "` meant.
 */
export function normaliseTag(tag: string): string {
	const trimmed = tag.trim().normalize('NFC');
	if (trimmed.length === 0) {
		return '';
	}
	return trimmed.startsWith('#') ? trimmed : `#${trimmed}`;
}

/** Whether any filter narrows anything. Drives `meta.scan.pre_filter`'s presence. */
export function hasFilters(filters: SearchFilters): boolean {
	return (
		filters.pathPrefix.length > 0 ||
		filters.tags.length > 0 ||
		filters.properties.length > 0 ||
		filters.modifiedAfter !== null
	);
}

/**
 * Whether a cache-backed narrower is in play, so the answer can be declared stale.
 *
 * `path_prefix` reads nothing from the cache — it compares against the path the listing
 * already returned — and `modified_after` compares a `stat` the listing already carried.
 * Only a tag or a property filter asks the cache about the file, and only those can miss
 * a change that happened after indexing.
 */
export function filtersAreCacheBacked(filters: SearchFilters): boolean {
	return filters.tags.length > 0 || filters.properties.length > 0;
}

/* ------------------------------------------------------------------------- *
 * Describing the filter for meta.scan.pre_filter
 * ------------------------------------------------------------------------- */

/** Most characters one filter value contributes to `pre_filter`, before truncation. */
const MAX_DESCRIBED_VALUE_CHARS = 64;

/**
 * Render one filter value compactly and boundedly.
 *
 * A value can be anything YAML produced, and `pre_filter` is a string in a fixed field:
 * an unbounded render would let one giant property value dominate the metadata block.
 * Scalars render as themselves and a list renders as its string elements; anything else
 * renders as its **shape**, because naming the shape is what an agent needs and inventing
 * a rendering of a nested object is not this field's job.
 */
export function describeFilterValue(value: unknown): string {
	if (typeof value === 'string') {
		return value;
	}
	if (typeof value === 'number' || typeof value === 'boolean') {
		return String(value);
	}
	if (Array.isArray(value)) {
		return value.filter((entry): entry is string => typeof entry === 'string').join(',');
	}
	if (value === null || value === undefined) {
		return '';
	}
	return typeof value;
}

/** One clause, or `null` when the filter it describes is not present. */
function clause(label: string, value: string): string | null {
	if (value.length === 0) {
		return null;
	}
	const rendered =
		value.length > MAX_DESCRIBED_VALUE_CHARS ? `${value.slice(0, MAX_DESCRIBED_VALUE_CHARS)}…` : value;
	return `${label}=${rendered}`;
}

/**
 * The `pre_filter` description, or `null` when nothing narrowed the candidate set.
 *
 * `properties.status=active` is exactly what docs/internal/search.md's example shows, because
 * that is the reading the field was written for. Several filters are comma-separated in
 * a fixed order — path, tags, properties, time — so the same request always produces the
 * same string and a caller can compare two responses' coverage by comparing one short
 * field.
 */
export function describeFilters(filters: SearchFilters): string | null {
	const clauses: (string | null)[] = [
		clause('path_prefix', filters.pathPrefix),
		clause('tags', filters.tags.join(',')),
		...filters.properties.map((property) =>
			clause(`properties.${property.name}`, describeFilterValue(property.equals)),
		),
		clause(
			'modified_after',
			filters.modifiedAfter === null ? '' : new Date(filters.modifiedAfter).toISOString(),
		),
	];
	const rendered = clauses.filter((part): part is string => part !== null);
	return rendered.length === 0 ? null : rendered.join(', ');
}

/* ------------------------------------------------------------------------- *
 * Matching
 * ------------------------------------------------------------------------- */

/**
 * Whether a cached tag satisfies a requested one, on a segment boundary.
 *
 * `#project` matches `#project` and `#project/obsidian`. It does **not** match
 * `#projectile`, because a tag hierarchy is not a string prefix — the same failure
 * `isWithinPrefix` exists to prevent for folders.
 */
export function tagSatisfies(requested: string, cached: string): boolean {
	if (requested.length === 0) {
		return false;
	}
	const held = cached.normalize('NFC');
	return held === requested || held.startsWith(`${requested}/`);
}

/** A value narrowed to the shapes a cached property can be compared in. */
type Comparable = string | number | boolean | readonly string[] | null;

/**
 * Narrow one cached property value to something comparable.
 *
 * The four `ports.ts` narrowers are the whole narrowing policy, and they are reused
 * rather than reimplemented so this filter cannot develop its own idea of what a list is.
 * A list whose elements are not all strings narrows to `null` rather than to an empty
 * list, because `[1, 2]` is not an empty list and comparing it as one would let
 * `equals: []` match a note whose property holds two numbers.
 *
 * A value that is none of these shapes — a nested mapping, a `Date` —
 * narrows to `null`, which matches nothing.
 */
function comparable(value: unknown): Comparable {
	if (typeof value === 'string') {
		return value.normalize('NFC');
	}
	if (typeof value === 'number' || typeof value === 'boolean') {
		return value;
	}
	if (Array.isArray(value)) {
		const list = propertyStringList({ value }, 'value').map((entry) => entry.normalize('NFC'));
		return list.length === 0 && value.length > 0 ? null : list;
	}
	return null;
}

/**
 * Whether one requested property condition holds for a candidate's cached properties.
 *
 * Two refusals, both in the same direction — match nothing rather than match something
 * nobody compared:
 *
 * - A **requested** value this API cannot compare (`{ equals: { nested: true } }`) matches
 *   nothing. Comparing `null` to `null` would turn "uncomparable" into "matches a note
 *   with no such property".
 * - A **held** value that is absent, `null`, or an unreadable shape matches nothing,
 *   because a note with no `status` is not a note whose `status` is `active`. An explicit
 *   `equals: null` therefore matches nothing either: it narrows to the same `null`, and
 *   "no comparable value on either side" is not a comparison this API will pretend to have
 *   made.
 *
 * A list on either side compares by membership when the other side is a scalar
 * (`status in [active, draft]`), and by order-sensitive equality when both are lists. A
 * YAML list has an order and `equals` is a value, so equality is the honest reading;
 * `contains` would be a different operator with a different name.
 */
export function propertyMatches(
	properties: Readonly<Record<string, unknown>>,
	filter: PropertyFilter,
): boolean {
	const wanted = comparable(filter.equals);
	if (wanted === null && filter.equals !== null && filter.equals !== undefined) {
		return false;
	}

	const name = heldName(properties, filter.name);
	const held = name === null ? null : comparable(properties[name]);
	if (held === null) {
		return false;
	}
	if (Array.isArray(held)) {
		if (Array.isArray(wanted)) {
			return held.length === wanted.length && held.every((entry, index) => entry === wanted[index]);
		}
		return typeof wanted === 'string' && held.includes(wanted);
	}
	return held === wanted;
}

/* ------------------------------------------------------------------------- *
 * The pre-filter itself
 * ------------------------------------------------------------------------- */

/** What the pre-filter kept, and what it dropped. */
export interface PreFilterOutcome {
	/** Survivors, sorted by path so the scan that follows is deterministic. */
	readonly candidates: readonly VaultFile[];
	/** How many markdown files the vault offered. */
	readonly considered: number;
	/** Excluded by `path_prefix`. */
	readonly droppedByPath: number;
	/** Excluded by a tag filter, before any property filter was consulted. */
	readonly droppedByTag: number;
	/** Excluded by a property filter. */
	readonly droppedByProperty: number;
	/** Excluded by `modified_after`. */
	readonly droppedByMtime: number;
	/**
	 * Excluded because the metadata cache held **no entry** for them, so a cache-backed
	 * narrower had nothing to judge them against. Always `0` with no cache-backed
	 * narrower, and equal to `cacheMisses` when there is one.
	 */
	readonly unindexed: number;
	/**
	 * The first candidate this phase did not consider, because the admitted budget had already
	 * stopped, or `null` when it considered every file.
	 *
	 * Named rather than implied: without it the scan would go on to answer from a subset and
	 * `meta.scan` would report nothing about the files that narrowing never reached.
	 */
	readonly stoppedAt: string | null;
}

/** The candidates, the index they are judged against, and the normal form to judge in. */
export interface PreFilterInput {
	readonly files: readonly VaultFile[];
	readonly structure: StructureReader;
	readonly filters: SearchFilters;
	/**
	 * The delegated normal form, **required**. Both the prefix and the candidate path go
	 * through it inside `isWithinPrefix`, and a caller that has not chosen one does not
	 * compile. See the module header.
	 */
	readonly normalise: PathNormaliser;
	/**
	 * The already-admitted read budget, consulted for its **stop reason only**.
	 *
	 * ## Why the pre-filter needs it at all
	 *
	 * `docs/internal/audit-repository.md` R-002: this loop walked the whole listing, awaiting a
	 * `getStructure` per candidate, with no charge, no yield and no deadline check — so the
	 * `request_deadline_ms` the caller set was not observed here at all, and on a large vault
	 * this phase alone could hold the editor's event loop for the whole pass.
	 *
	 * **`stopReason()`, never `charge()`.** This phase reads the metadata cache and no file
	 * bytes, and every survivor is charged again by the scan loop that follows. Charging
	 * here would bill the caller twice for one note and make the published
	 * `per_credential` figure a worse promise than an unbounded loop.
	 */
	readonly reads: ScanReadBudget;
	/** Injected event-loop yield, on the same batching the scan loop uses. */
	readonly yieldToEventLoop: () => Promise<void>;
}

const NO_CANDIDATES: readonly VaultFile[] = Object.freeze([]);

/**
 * Files considered between two event-loop yields.
 *
 * The same value `text.ts` uses for its scan loop. Deliberately not shared: this module
 * takes no dependency on a scan service, and two constants of the same size in two
 * different loops is not a rule worth centralising.
 */
export const PREFILTER_BATCH_SIZE = 8;

/**
 * Narrow `files` using the metadata cache, reading no bytes.
 *
 * Narrowers run **cheapest first** — path, then time, then the two cache-backed ones —
 * because every filter that fires saves the next. A `path_prefix` over a 5,000-note vault
 * drops to a few dozen before a single `getStructure` call is made.
 *
 * `droppedByTag` and `droppedByProperty` are a **cost order**, not a counterfactual: a
 * candidate both would have rejected is counted against tags, because tags were asked
 * first. Neither number claims which filter "would have" matched it.
 *
 * Walking in path order is not cosmetic: a search that stops here resumes at a path, so
 * everything before that path must have been judged. `listMarkdownFiles()` returns the
 * vault's own order, which is filesystem order, so without it the same request could also
 * consider a different subset of candidates on two machines — and once
 * `MAX_FILES_PER_REQUEST` cuts that list, a different subset of the vault is a
 * **different answer**, not the same answer in a different order. `tests/unit/search-text.test.ts`
 * asserts the ranking is reproducible, and this is where reproducibility starts.
 */
export async function preFilter(input: PreFilterInput): Promise<PreFilterOutcome> {
	const { structure, filters, normalise, reads, yieldToEventLoop } = input;
	const files = [...input.files].sort(byPath);
	const byPrefix = filters.pathPrefix.length > 0;
	const byMtime = filters.modifiedAfter !== null;
	const byTag = filters.tags.length > 0;
	const byProperty = filters.properties.length > 0;
	const cacheBacked = byTag || byProperty;

	const survivors: VaultFile[] = [];
	let droppedByPath = 0;
	let droppedByTag = 0;
	let droppedByProperty = 0;
	let droppedByMtime = 0;
	let unindexed = 0;
	let stoppedAt: string | null = null;

	for (let index = 0; index < files.length; index += 1) {
		const file = files[index];
		if (file === undefined) {
			break;
		}

		// Cooperative, and on the same two controls the scan loop uses. Yielding first means a
		// candidate that cannot be narrowed cannot skip the hand-back; the stop check is
		// per-candidate and therefore tighter than "per batch", and the batch only decides
		// where the loop gives the event loop back.
		if (index > 0 && index % PREFILTER_BATCH_SIZE === 0) {
			await yieldToEventLoop();
		}
		if (reads.stopReason() !== null) {
			stoppedAt = file.path;
			break;
		}

		// A path and a stat the listing already carried: no cache, no read, and therefore
		// no possible staleness.
		if (byPrefix && !isWithinPrefix(file.path, filters.pathPrefix, normalise)) {
			droppedByPath += 1;
			continue;
		}
		if (byMtime && filters.modifiedAfter !== null && file.mtime < filters.modifiedAfter) {
			droppedByMtime += 1;
			continue;
		}
		if (!cacheBacked) {
			survivors.push(file);
			continue;
		}

		const cached = await structure.getStructure(file.path);
		if (cached === null) {
			// Unindexed, so no cached tags and no cached properties: a filter cannot say
			// whether it matches. Excluded, and counted so the exclusion is declared in
			// `meta.scan.unindexed` rather than being a silent narrowing.
			unindexed += 1;
			continue;
		}
		if (byTag && !matchesTags(cached, filters.tags)) {
			droppedByTag += 1;
			continue;
		}
		if (byProperty && !matchesProperties(cached, filters.properties)) {
			droppedByProperty += 1;
			continue;
		}
		survivors.push(file);
	}

	return Object.freeze({
		candidates: survivors.length === 0 ? NO_CANDIDATES : Object.freeze(survivors),
		considered: files.length,
		droppedByPath,
		droppedByTag,
		droppedByProperty,
		droppedByMtime,
		unindexed: cacheBacked ? unindexed : 0,
		stoppedAt,
	});
}

/**
 * Every requested tag present, each matching on a segment boundary.
 *
 * AND across requested tags, which is what narrowing means: a union would return more
 * notes than the caller asked for, and none of the eight omission reasons describes
 * returning more than was requested.
 */
function matchesTags(cached: CachedStructure, requested: readonly string[]): boolean {
	return requested.every((tag) => cached.tags.some((held) => tagSatisfies(tag, held)));
}

/** Every requested property condition holds. */
function matchesProperties(cached: CachedStructure, requested: readonly PropertyFilter[]): boolean {
	return requested.every((filter) => propertyMatches(cached.properties, filter));
}

/**
 * Ascending path, in code-unit order.
 *
 * A `localeCompare` would order `A.md` and `a.md` differently under different locales,
 * and a scan that reads a different set of candidates under a different locale is a
 * different answer. Code-unit order is the one comparison every JavaScript
 * implementation agrees on, which is what "reproducible" has to mean here.
 */
function byPath(left: VaultFile, right: VaultFile): number {
	if (left.path === right.path) {
		return 0;
	}
	return left.path < right.path ? -1 : 1;
}
