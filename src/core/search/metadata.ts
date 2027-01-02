/**
 * Metadata search — the service behind `POST /v1/search/metadata`.
 *
 * ## The cheap endpoint, and that is the whole design
 *
 * docs/internal/search.md: metadata search "serves the structured case — 'every note where `status`
 * is `active`' — without a text query. Also core, and served entirely from the metadata
 * cache, so it costs no file reads and is cheap under a swarm."
 *
 * So this module **never reads a file**. `listMarkdownFiles()` is an in-memory listing and
 * `getStructure()` is a cache lookup; both are index operations the port declares as costing
 * nothing. `meta.scan.files_read` is therefore always `0`, and that is the point: a throttled
 * agent can still answer "which notes are active" while it cannot answer "what does this
 * phrase match", because this endpoint spends none of the budget that throttled it.
 *
 * ## Identities, not bodies
 *
 * A result is a path, a title, a modification time, the note's cached tags, and — only when
 * the request asked about a property — that property's value. **No content.** The reason is the
 * one docs/internal/search.md gives: a caller "can page a large result set cheaply and then read only
 * what it needs". A result carrying a body would make paging 50 identities cost 50 note
 * bodies, and the byte ceiling would turn "page cheaply" into "page expensively".
 *
 * ## Everything here is cache-derived, and it says so
 *
 * This is the one place in the core where the **cache is the answer** rather than a filter in
 * front of one. docs/internal/concurrency.md permits exactly that: "The cache serves pre-filtering and
 * graph queries — backlinks, tag listings — where the whole-vault view is the point and slight
 * staleness is acceptable", and a tag listing is a tag listing. That is true of every answer, so it
 * is documented and not sent: `meta.scan.pre_filter_stale` was `true` each time and told nobody
 * anything. `unindexed`, the count of notes that could be missing, is sent.
 *
 * A caller needing exactness reads the note, which parses its properties from its own bytes
 * (docs/internal/concurrency.md, "Snapshot consistency").
 *
 * ## Only the deadline can stop this walk
 *
 * `ScanReadBudget`'s two triggers are `deadline` and `rate_limit`, and this service honours
 * **only the first**. Charging a file-read budget for cache lookups would be a lie about what
 * the budget measures ("Cost is measured in **file reads**, not requests", docs/internal/search.md), and
 * refusing a zero-read query because the read bucket is empty would mean the one endpoint a
 * throttled agent could still use is the one it cannot reach. The same predicate and the same
 * latch are used, so it remains one mechanism with two triggers; only one trigger is live here,
 * and which one is named here rather than left to be discovered.
 *
 * The deadline is still honoured, because a whole-vault walk is not free: 5,000 cache lookups
 * with an object projection each is cheap per call and not nothing in aggregate. The walk
 * checks the deadline in batches and stops with a `deadline` omission naming the first
 * candidate it did not judge — a partial, labelled, pageable answer, never an error.
 *
 * REPORTED: docs/internal/search.md's metadata example declares `property`, `tags`, and `max_results`
 * only. It does not say whether a `path_prefix` filter narrows this endpoint too, though text
 * search has one and it would cost nothing here. It is **not** implemented, because inventing
 * an undeclared filter is how a contract grows a shape nobody agreed to. The omission is
 * recorded rather than filled.
 *
 * This module imports nothing from `obsidian`, so it is testable without a runtime.
 */

import { ApiError } from '../../errors.js';
import { budgetReport, requireAcceptableByteBudget, type BudgetReport, type OmittedItem } from '../budget.js';
import { checkAll } from '../checks.js';
import { heldName, type CachedStructure, type VaultFile, type VaultPorts } from '../vault/ports.js';
import { canonicalKey, type ResultCache } from './cache.js';
import { folded } from './matcher.js';
import {
	describeFilterValue,
	normaliseTag,
	propertyMatches,
	tagSatisfies,
	type PropertyFilter,
} from './prefilter.js';
import { isWithinPrefix, type PathNormaliser } from '../vault/paths.js';
import {
	scanReport,
	takePage,
	type ScanReadBudget,
	type ScanReport,
	type ScannedResult,
} from './scan.js';

/* ------------------------------------------------------------------------- *
 * Constants
 * ------------------------------------------------------------------------- */

/**
 * Candidates judged between two event-loop yields.
 *
 * The same eight `SCAN_BATCH_SIZE` uses for reads: the batch only decides where to hand the
 * event loop back, and this walk holds no budget slot of its own.
 */
export const METADATA_SCAN_BATCH_SIZE = 8;

/* ------------------------------------------------------------------------- *
 * The request
 * ------------------------------------------------------------------------- */

/** One property condition, as the caller states it. */
export interface MetadataPropertyRequest {
	readonly name: string;
	/** Compared after the same narrowing every cached property goes through. */
	readonly equals: unknown;
}

/**
 * One metadata search.
 *
 * Neither `property` nor `tags` is required: with neither, this is a bounded, paged listing
 * of the vault's markdown files with their tags, which costs no reads and is a legitimate
 * thing to want. REPORTED as an interpretation — docs/internal/search.md's example declares both.
 */
export interface MetadataSearchRequest {
	/** One property condition. Absent for a listing or a tag-only query. */
	readonly property?: MetadataPropertyRequest;
	/**
	 * Tags that must **all** be present, each matching on a segment boundary: `project`
	 * matches `#project` and `#project/obsidian`, never `#projectile`.
	 */
	readonly tags?: readonly string[];
	/** Part of the file name without `.md`. Letter case and accents do not count. */
	readonly name?: string;
	/** One folder, compared as text search compares it. Raw: it is normalised here. */
	readonly path_prefix?: string;
	readonly max_response_bytes: number;
	readonly max_results: number;
	/** Opaque cursor from a previous page. */
	readonly cursor?: string;
	/**
	 * The vault revision this request is answered against — the caller's number, read from
	 * its runtime seam for this request, for the reason `searchText` takes it: the cache and
	 * the cursor are both keyed on it.
	 */
	readonly vault_revision: number;
}

/* ------------------------------------------------------------------------- *
 * The result
 * ------------------------------------------------------------------------- */

/**
 * One matching note's identity.
 *
 * `tags` is the whole cached tag list rather than just the requested one, so a caller can
 * check *which* tag satisfied a hierarchical match instead of trusting it. `properties` is
 * **absent** when the request named no property — "not asked about" and "asked and absent" are
 * different answers, and only the first is true here.
 */
export interface MetadataSearchItem {
	readonly path: string;
	/** File name without the extension. */
	readonly title: string;
	/**
	 * Modification time from the vault listing's `stat`.
	 *
	 * A coarser instant than a text result's, and deliberately so: this endpoint reads
	 * nothing, so there are no bytes to take a stat beside. `VaultFile.mtime` is documented as
	 * being for reporting and coarse pre-filtering, which is exactly this use.
	 */
	readonly updated_at: string;
	/** Every tag the metadata cache holds, leading `#` included. */
	readonly tags: readonly string[];
	/** Only the property the request asked about, when it asked. */
	readonly properties?: Readonly<Record<string, unknown>>;
}

/** One assembled metadata search, before it becomes an envelope. */
export interface MetadataSearchAssembly {
	readonly results: readonly MetadataSearchItem[];
	readonly report: BudgetReport;
	readonly omitted: readonly OmittedItem[];
	readonly warnings: readonly string[];
	readonly scan: ScanReport;
	/** Where the rest of the result set starts. Absent on the last page. */
	readonly next_cursor?: string;
}

/** Everything the walk needs besides the request. */
export interface MetadataSearchServices {
	readonly vault: VaultPorts;
	/**
	 * The same cooperative abort discipline `searchText` uses, admitted for this request. Only
	 * its `deadline` trigger is live here; see the module header.
	 */
	readonly reads: ScanReadBudget;
	/** The shared result cache. Required: an absent one would make `result_cache` a lie. */
	readonly cache: ResultCache<ScannedResult<MetadataSearchItem>>;
	/** The delegated path normal form the folder is compared in. */
	readonly normalise: PathNormaliser;
	/** Injected clock. This module reads no clock of its own. */
	readonly now: () => number;
	/** Injected event-loop yield. The caller owns its timers; this module owns none. */
	readonly yieldToEventLoop: () => Promise<void>;
}

/* ------------------------------------------------------------------------- *
 * Conditions
 * ------------------------------------------------------------------------- */

/** The request's conditions, normalised. Exported so a caller can name the type. */
export interface MetadataConditions {
	readonly property: PropertyFilter | null;
	readonly tags: readonly string[];
	/** Folded as text search folds it, or null when no name was asked for. */
	readonly name: string | null;
	/** Empty when no folder was asked for. */
	readonly pathPrefix: string;
}

/**
 * Narrow the request's conditions, or refuse one that cannot be a condition.
 *
 * An empty property name is `INVALID_ARGUMENT` rather than "matches notes with no properties":
 * an empty key is not a key, and the second reading would quietly answer a different question
 * than the one asked.
 *
 * @throws ApiError `INVALID_ARGUMENT`.
 */
export function normaliseConditions(
	request: MetadataSearchRequest,
	normalise: PathNormaliser,
): MetadataConditions {
	const requested = request.property;
	if (
		requested !== undefined &&
		(typeof requested.name !== 'string' || requested.name.trim().length === 0)
	) {
		throw new ApiError('INVALID_ARGUMENT', 'property.name must be a non-empty string.', {
			retryable: false,
			recovery: {
				action: 'correct_request_parameters',
				parameters: { parameter: 'property.name' },
			},
			details: { parameter: 'property.name' },
		});
	}

	// An agent that knows a file name often sends it whole.
	const name = request.name === undefined ? null : folded(request.name.replace(/\.md\s*$/i, '').trim());
	if (name === '') {
		throw new ApiError('INVALID_ARGUMENT', 'name must hold part of a file name. Leave it out to list every note.', {
			retryable: false,
			recovery: { action: 'correct_request_parameters', parameters: { parameter: 'name' } },
			details: { parameter: 'name' },
		});
	}

	return Object.freeze({
		name,
		property:
			requested === undefined
				? null
				: Object.freeze({ name: requested.name.trim(), equals: requested.equals }),
		tags: Object.freeze((request.tags ?? []).map(normaliseTag).filter((tag) => tag.length > 0)),
		pathPrefix: normalise(request.path_prefix ?? ''),
	});
}

/**
 * The `pre_filter` description for this request, or `null` when nothing narrowed.
 *
 * `properties.status=active` — the same reading docs/internal/search.md's text-search example shows,
 * from the same formatter in `prefilter.ts`, so the field means one thing across the whole
 * search surface.
 */
export function describeConditions(conditions: MetadataConditions): string | null {
	const property =
		conditions.property === null
			? null
			: describeClause(`properties.${conditions.property.name}`, conditions.property.equals);
	const tags =
		conditions.tags.length === 0 ? null : describeClause('tags', conditions.tags.join(','));
	const parts = [describeClause('path_prefix', conditions.pathPrefix), describeClause('name', conditions.name ?? ''), property, tags].filter((part) => part !== null);
	return parts.length === 0 ? null : parts.join(', ');
}

function describeClause(label: string, value: unknown): string | null {
	const rendered = describeFilterValue(value);
	return rendered.length === 0 ? null : `${label}=${rendered}`;
}

/**
 * The question, without the budget — and the cursor's scope.
 *
 * Excludes the budget and the revision for the reasons `textSearchQuestion` gives: a position
 * in a ranked set does not depend on how much of it was asked for, and the revision is
 * checked separately with its own recovery.
 */
export function metadataSearchQuestion(
	request: MetadataSearchRequest,
	conditions: MetadataConditions,
): Record<string, unknown> {
	return {
		service: 'search_metadata',
		property_name: conditions.property?.name ?? null,
		property_equals: conditions.property?.equals ?? null,
		tags: conditions.tags,
		name: conditions.name,
		path_prefix: conditions.pathPrefix,
	};
}

/** The shared cache key: the question, plus `(budget, vault_revision)`. */
export function metadataSearchCacheKey(
	request: MetadataSearchRequest,
	conditions: MetadataConditions,
	vaultRevision: number,
): string {
	return canonicalKey({
		...metadataSearchQuestion(request, conditions),
		max_response_bytes: request.max_response_bytes,
		max_results: request.max_results,
		vault_revision: vaultRevision,
	});
}

/* ------------------------------------------------------------------------- *
 * The service
 * ------------------------------------------------------------------------- */

/**
 * Match the vault's index against property and tag conditions, reading nothing.
 *
 * The order is the contract:
 *
 * 1. Validate — a refusal before the cache and before the walk.
 * 2. Normalise the conditions, so the matcher and the cache key agree on the question.
 * 3. Ask the shared cache. A hit skips the walk entirely.
 * 4. Otherwise list (no reads), judge every candidate against the cache, rank by path.
 * 5. Slice into a page under both budgets.
 *
 * @throws ApiError `INVALID_ARGUMENT` for a bad condition, cursor, or `max_results`, and
 * `RESULT_LIMIT_EXCEEDED` for `max_response_bytes` above the published ceiling. Never `RATE_LIMITED`:
 * this endpoint charges nothing, so an exhausted read bucket is not a refusal it can issue.
 */
export async function searchMetadata(
	request: MetadataSearchRequest,
	services: MetadataSearchServices,
): Promise<MetadataSearchAssembly> {
	const { conditions } = checkAll({
		max_response_bytes: () => requireAcceptableByteBudget(request.max_response_bytes),
		conditions: () => normaliseConditions(request, services.normalise),
	});
	const described = describeConditions(conditions);
	const startedAt = services.now();

	const key = metadataSearchCacheKey(request, conditions, request.vault_revision);
	const cached = services.cache.get(key, request.vault_revision);

	let scan: ScannedResult<MetadataSearchItem>;
	if (cached !== undefined) {
		scan = cached;
	} else {
		scan = await walkIndex(conditions, services);
		if (scan.complete) {
			services.cache.store(key, request.vault_revision, scan);
		}
	}

	// The same key the cache is keyed on, so the cursor and the cache agree on what one
	// request is — one notion of "the same question", not two.
	const page = takePage(scan.items, {
		...request,
		scope: canonicalKey(metadataSearchQuestion(request, conditions)),
	});

	return Object.freeze({
		results: page.items,
		report: budgetReport(page.budget),
		omitted: Object.freeze([...scan.omitted, ...page.omitted]),
		warnings: Object.freeze([...scan.warnings, ...page.warnings]),
		scan: scanReport({
			files_considered: scan.files_considered,
			// Always zero, and present rather than absent: this endpoint reads nothing, and a
			// caller should not need a second field name to learn that.
			files_read: 0,
			files_matched: scan.items.length,
			pre_filter: described,
			unindexed: scan.unindexed,
			elapsed_ms: Math.max(0, services.now() - startedAt),
			result_cache: cached === undefined ? 'miss' : 'hit',
		}),
		...(page.next_cursor === undefined ? {} : { next_cursor: page.next_cursor }),
	});
}

/* ------------------------------------------------------------------------- *
 * The walk
 * ------------------------------------------------------------------------- */

/**
 * Judge every candidate against the cache, in path order, charging nothing.
 *
 * Path order rather than listing order, for the reason `preFilter` sorts: the set is paged
 * with a cursor, so the order has to be the same on every machine or page two of one query
 * could repeat or skip a note. Code-unit order is the only comparison every JavaScript
 * implementation agrees on.
 *
 * An unindexed candidate — the cache holds no entry — is **included** when no condition ran (it
 * is a real file with no known tags, and a listing should list it) and **excluded** when one
 * did, because there is nothing to judge it against. Either way it is counted, so a caller can
 * tell "no such note" from "no such note *in the index*".
 */
async function walkIndex(
	conditions: MetadataConditions,
	services: MetadataSearchServices,
): Promise<ScannedResult<MetadataSearchItem>> {
	const warnings: string[] = [];
	const omissions: OmittedItem[] = [];
	const narrowing = conditions.property !== null || conditions.tags.length > 0;

	// A listing is an in-memory operation: the port documents it as reading no bytes.
	const files = await services.vault.files.listMarkdownFiles();
	const candidates = files
		.filter(({ path }) => isWithinPrefix(path, conditions.pathPrefix, services.normalise))
		// From the listing and not the index, so a note that is not indexed yet is found too.
		.filter(({ basename }) => conditions.name === null || folded(basename).includes(conditions.name))
		.sort(byPath);

	const items: MetadataSearchItem[] = [];
	let unindexed = 0;
	let stoppedAt: string | null = null;

	for (let index = 0; index < candidates.length; index += 1) {
		const candidate = candidates[index];
		if (candidate === undefined) {
			break;
		}

		// Yielded at a batch boundary, and before any `continue` below, so a candidate that is
		// filtered out cannot skip the hand-back that keeps this walk cooperative.
		if (index > 0 && index % METADATA_SCAN_BATCH_SIZE === 0) {
			await services.yieldToEventLoop();
		}

		// One predicate, one latch, and only the `deadline` trigger live: nothing here is
		// charged, so an exhausted read bucket is not this walk's business. See the header.
		if (stoppedAt === null && services.reads.stopReason() === 'deadline') {
			stoppedAt = candidate.path;
			break;
		}

		const cached = await services.vault.structure.getStructure(candidate.path);
		if (cached === null) {
			unindexed += 1;
			if (!narrowing) {
				items.push(itemFor(candidate, null, conditions));
			}
			continue;
		}
		if (!satisfies(cached, conditions)) {
			continue;
		}
		items.push(itemFor(candidate, cached, conditions));
	}

	if (stoppedAt !== null) {
		omissions.push({ path: stoppedAt, reason: 'deadline' });
		warnings.push(
			`The index walk stopped at ${stoppedAt} at the request deadline, so the answer is partial ` +
				'and the first unjudged candidate is named in meta.omitted with reason "deadline". Raise ' +
				'the deadline within its published ceiling, or narrow the conditions.',
		);
	}

	if (unindexed > 0 && narrowing) {
		warnings.push(
			`${String(unindexed)} file(s) had no metadata-cache entry, so a tag or property condition ` +
				'could not judge them and they were excluded without being read. meta.scan.unindexed reports ' +
				'the count; drop the conditions for a listing.',
		);
	}

	return Object.freeze({
		items: Object.freeze(items),
		files_considered: candidates.length,
		// Structurally zero: this endpoint reads nothing. Present so a caller reading
		// `meta.scan.files_read` finds the same field on both search endpoints.
		files_read: 0,
		unindexed,
		omitted: Object.freeze(omissions),
		warnings: Object.freeze(warnings),
		complete: stoppedAt === null,
	});
}

/** One candidate's identity, from the cache and the listing. Never a body. */
function itemFor(
	file: VaultFile,
	cached: CachedStructure | null,
	conditions: MetadataConditions,
): MetadataSearchItem {
	const wanted = conditions.property;
	const held = wanted === null || cached === null ? null : heldName(cached.properties, wanted.name);
	const properties =
		wanted === null
			? undefined
			: cached !== null && held !== null
				? Object.freeze({ [wanted.name]: cached.properties[held] })
				: Object.freeze({});

	return Object.freeze({
		path: file.path,
		title: file.basename,
		updated_at: new Date(file.mtime).toISOString(),
		tags: cached?.tags ?? Object.freeze([]),
		// The requested property only, and absent entirely when none was requested. A property
		// the note does not carry publishes as an empty bag rather than a `null` value, which
		// would assert something the note does not have.
		...(properties === undefined ? {} : { properties }),
	});
}

/** Every condition holds. A note with no cache entry can satisfy neither. */
function satisfies(cached: CachedStructure, conditions: MetadataConditions): boolean {
	const tagsHold =
		conditions.tags.length === 0 ||
		conditions.tags.every((tag) => cached.tags.some((held) => tagSatisfies(tag, held)));
	if (!tagsHold) {
		return false;
	}
	return conditions.property === null || propertyMatches(cached.properties, conditions.property);
}

/** Ascending path, in code-unit order. See the walk's header. */
function byPath(left: VaultFile, right: VaultFile): number {
	if (left.path === right.path) {
		return 0;
	}
	return left.path < right.path ? -1 : 1;
}
