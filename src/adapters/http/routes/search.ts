/**
 * `POST /v1/search/text` and `POST /v1/search/metadata` — the whole search surface of v1.
 *
 * ## Two routes, both core, both zero-plugin
 *
 * There is no semantic endpoint in v1, and that is a scope decision rather than an omission. The
 * `search` feature toggle still exists in the registry because a later phase will need it, but
 * nothing in this build is gated on it: an agent that wants to search this vault needs no plugin, no
 * toggle, and no index.
 *
 * `docs/search.md` originally specified a third route, `/v1/search/semantic`, declared and gated so
 * an agent asking for semantic search would be told it was unavailable rather than inferring it from
 * a 404. That route is **not** in v1, and `docs/search.md`, `docs/api-contract.md`, and
 * `docs/roadmap.md` have been corrected to match. The reasoning is worth keeping, because it is the
 * reason this is a decision and not an oversight: a declared-but-unreachable endpoint is a promise
 * this build cannot keep, and publishing one costs an agent a round trip to learn something
 * `/v1/capabilities` could have told it outright — or would have told it, had the feature existed.
 *
 * ## Why split by path, restated because it is the load-bearing decision
 *
 * `docs/search.md` rejected a single `POST /v1/search` with a `mode` parameter defaulting to
 * `semantic`: "the default is the one that is usually unavailable, so the most common call fails, and
 * a single `mode` enum conflates two unrelated axes". Two URLs make the guarantee structural rather
 * than conventional. It also keeps working when a third mode arrives: adding a path is additive to
 * the contract, whereas adding a `mode` member would change what an existing URL means.
 *
 * ## The two routes are genuinely different, not one route twice
 *
 * `text` is the expensive path: Obsidian has no `Vault.search()`, so a lexical search reads the text
 * of every candidate file and a search is a bulk read. `metadata` is served entirely from the
 * in-memory cache and costs **zero** file reads, which is why `meta.scan.files_read` is `0` there
 * rather than a small number. Conflating them would hide the cheap one behind the expensive one's
 * reputation — and the cheap one is the right answer far more often than the expensive one.
 *
 * ## The declared schema validates; it is not only for the document
 *
 * Each handler reads `c.req.valid('json')` — the value `@hono/zod-openapi` parsed *and validated*
 * against the *same* `zod` schema that generates the OpenAPI request body, with a rejection turned
 * into `INVALID_ARGUMENT` by the app's `defaultHook`. Declaring a schema for the document and then
 * hand-rolling the validation would be two definitions of one request, free to disagree; that is
 * the drift this repository is built against, and an earlier draft of this file did exactly it.
 *
 * ## `meta.search` and `meta.scan` are added by composing, not by widening core
 *
 * Core's `buildContentMeta` builds the shared `ContentMeta` and knows nothing about search. The two
 * search blocks are spread onto its result here, in the adapter, and the body is then serialised
 * against `searchEnvelope(...)`. So the required truncation fields are still built in one place by
 * core, the search-specific provenance is added where it belongs, and a search response still cannot
 * be *described* without both blocks.
 *
 * ## No `obsidian` import
 *
 * Nothing here names an Obsidian type.
 */

import { createRoute, z } from '@hono/zod-openapi';

import { REQUEST_DEADLINE_MS_HEADER } from '../middleware.js';

import { scopeExtension } from '../../../core/auth/scopes.js';
import { omitted, type OmittedItem } from '../../../core/budget.js';
import { buildContentMeta, chargeEnvelope } from '../../../core/envelope.js';
import { searchMetadata } from '../../../core/search/metadata.js';
import { searchText } from '../../../core/search/text.js';
import type { SearchFilterInput } from '../../../core/search/prefilter.js';
import type { ScanReport } from '../../../core/search/scan.js';
import type { BudgetReport } from '../../../core/budget.js';
import { errorRefusal, jsonBody, SESSION_REFUSALS } from '../schema.js';
import { deadlineRequirement, guardFor, type RouteMount, type RouteContext } from './mount.js';
import { requireVault, type ResolvedAppServices } from '../app.js';
import { cursorField, resultList, searchEnvelope } from '../search-schema.js';
import { maxBytesField, maxItemsField, requestDeadlineMsHeader } from '../budget.js';
import {
	admitSearch,
	scanBudgetFrom,
	requireSearchRuntime,
	type SearchAdmission,
	type SearchRuntime,
} from './search-runtime.js';

/* ------------------------------------------------------------------------- *
 * Request schemas — these validate and generate, from one declaration
 * ------------------------------------------------------------------------- */

/**
 * How many tag values one request may narrow on.
 *
 * ## Why this is bounded at all
 *
 * `docs/audit-repository.md` R-002: `matchesTags` is `requested.every(tag =>
 * cached.tags.some(…))`, so the pre-filter's work is *files × requested × cached tags*.
 * With the body ceiling alone, roughly 2,000 tags fit in a request, which on a
 * 5,000-note vault is five million string comparisons on the editor's event loop for one
 * call — and narrowing by tag is a convenience filter, not a query language.
 *
 * 32 is a judgement rather than a measurement: a note carrying 32 distinct tags is
 * already unusual, and a caller wanting that many intersections wants a search, not a
 * filter. Declared in the schema rather than in `src/core/limits.ts` so the generated
 * document publishes it as `maxItems` — an agent reads the bound instead of discovering
 * it as a 400.
 *
 * `shortcut: 32 is a judgement, not a measurement; raise it if real filter usage ever
 * reaches the ceiling, and publish a real count in /v1/capabilities when it does.`
 */
const MAX_TAG_FILTER_VALUES = 32;

/** `resultList` with a bound. `resultList` returns a readonly array, which has no `.max()`. */
const tagFilterList = z.array(z.string()).max(MAX_TAG_FILTER_VALUES).readonly();

/**
 * `filters` for a lexical search.
 *
 * `properties` is a **map** here rather than the single `property` condition the metadata endpoint
 * takes, because the two questions have different shapes: "notes where status is active" is one
 * condition and belongs in its own field, while "narrow by several frontmatter values at once" is a
 * set of equalities and belongs in a map. Forcing one shape onto both would make one of them worse.
 * `createFilters` sorts the map's keys, so property order does not fork the cache key.
 */
const textFiltersSchema = z
	.object({
		path_prefix: z.string().optional().openapi({
			description:
				'Vault-relative prefix, normalised in the delegated form before comparison, so a prefix ' +
				'written in another Unicode form still matches. The vault root is the empty string, ' +
				'which matches everything.',
			example: 'Projects/',
		}),
		tags: tagFilterList.optional().openapi({
			description:
				'Tags that must all be present. Each matches on a segment boundary: `project` matches ' +
				'`#project` and `#project/obsidian`, never `#projectile`. The leading `#` is optional. ' +
				`At most ${String(MAX_TAG_FILTER_VALUES)} values.`,
		}),
		properties: z
			.record(z.string(), z.unknown())
			.optional()
			.openapi({
				description:
					'Frontmatter values that must match exactly, as a name-to-value map. Applied against ' +
					'the metadata cache before any file is read, and therefore eventually consistent: a ' +
					'note whose properties changed moments ago may be missed. That staleness is reported ' +
					'in meta.scan. Drop the filters for exactness.',
				example: { status: 'active' },
			}),
		modified_after: z
			.number()
			.int()
			.nonnegative()
			.optional()
			.openapi({
				description:
					'Epoch milliseconds; a candidate must have been modified at or after this. A number ' +
					'rather than an ISO string because this is a comparison and core holds no date-format ' +
					'opinion.',
			}),
	})
	.openapi('TextSearchFilters');

const searchTextRequestSchema = z
	.object({
		query: z.string().openapi({
			description:
				'Space-separated words, all of which must appear. Refused when empty rather than treated ' +
				'as "match everything": that is the most expensive request this API serves, and a caller ' +
				'who wants the whole vault has /v1/search/metadata.',
			example: 'release plan',
		}),
		filters: textFiltersSchema.optional(),
		max_response_bytes: maxBytesField,
		max_results: maxItemsField,
		cursor: cursorField,
	})
	.openapi('SearchTextRequest');

/** One equality on a frontmatter property. */
const metadataPropertySchema = z
	.object({
		name: z.string().min(1).openapi({
			description: 'Property name. An empty name is refused rather than matching every note.',
		}),
		equals: z.unknown().openapi({
			description:
				'The value to match. Always needed, though the schema cannot say so without breaking v1: a ' +
				'condition without it is refused. Compared against a third-party index whose value type is unknown, so ' +
				'it is narrowed by core rather than typed by this contract.',
		}),
	})
	.openapi('MetadataPropertyCondition');

const searchMetadataRequestSchema = z
	.object({
		property: metadataPropertySchema.optional(),
		tags: tagFilterList.optional().openapi({
			description:
				'Tags that must all be present, matched on a segment boundary as in text search. ' +
				`At most ${String(MAX_TAG_FILTER_VALUES)} values.`,
		}),
		max_response_bytes: maxBytesField,
		max_results: maxItemsField,
		cursor: cursorField,
	})
	.openapi('SearchMetadataRequest');

/**
/* ------------------------------------------------------------------------- *
 * Result schemas
 * ------------------------------------------------------------------------- */

/**
 * One lexical match.
 *
 * `properties` is **absent when the request named no property filter** — "not asked about" and
 * "asked and absent" are different answers, and only the first is true here. The same rule
 * `MetadataSearchItem` follows, and it is why the field is optional rather than an empty object.
 */
const textResultSchema = z
	.object({
		path: z.string().openapi({ description: 'Vault-relative path, as the vault addresses it.' }),
		title: z.string().openapi({ description: 'File name without the extension.' }),
		score: z.number().openapi({
			description:
				"The provider's own score, which is a relevance order and not a probability. Comparing it " +
				"across providers is meaningless, which is why `provider` sits beside it in meta.",
		}),
		snippet: z.string().openapi({
			description:
				'Text around the first match, byte-bounded, prefixed and/or suffixed with `…` when the ' +
				'window does not reach the ends of the note.',
		}),
		headings: resultList(z.string()).openapi({
			description: 'Up to 12 heading texts in document order. Fenced code is skipped.',
		}),
		properties: z
			.record(z.string(), z.unknown())
			.optional()
			.openapi({ description: 'Exactly the properties the request filtered on. Absent when it named none.' }),
		updated_at: z.string().openapi({ description: 'mtime of the bytes read for this result, as UTC ISO 8601.' }),
		revision: z.string().openapi({
			description: 'Content hash of those bytes, so this result can be written against.',
		}),
	})
	.openapi('TextSearchResult');

/**
 * One matching note's identity.
 *
 * No body and no `revision`: this endpoint reads nothing, so there are no bytes to hash. It exists
 * so a caller can page a large result set cheaply and then read only what it needs.
 */
const metadataResultSchema = z
	.object({
		path: z.string().openapi({ description: 'Vault-relative path.' }),
		title: z.string().openapi({ description: 'File name without the extension.' }),
		updated_at: z.string().openapi({
			description:
				'Modification time from the vault listing. Coarser than a text result, deliberately: this ' +
				'endpoint reads no bytes, so there is no stat to take beside content.',
		}),
		tags: resultList(z.string()).openapi({
			description:
				'Every tag the metadata cache holds, leading `#` included, so a caller can check which tag ' +
				'satisfied a hierarchical match instead of trusting it.',
		}),
		properties: z
			.record(z.string(), z.unknown())
			.optional()
			.openapi({ description: 'Only the property the request asked about, when it asked.' }),
	})
	.openapi('MetadataSearchResult');

/* ------------------------------------------------------------------------- *
 * Routes
 * ------------------------------------------------------------------------- */

/** Every search route answers 200 with the same envelope shape, so it is built once. */
function searchResponse(data: z.ZodType, name: string) {
	return {
		description: 'Matching notes, with provenance and truncation metadata.',
		...jsonBody(searchEnvelope(data, name)),
	};
}

/** `POST /v1/search/text` — lexical, core, no plugin required. */
export const textRoute = createRoute({
	method: 'post',
	path: '/v1/search/text',
	operationId: 'search_text',
	tags: ['search'],
	summary: 'Search the vault lexically.',
	description:
		'The expensive path: Obsidian has no Vault.search(), so this reads the text of every candidate ' +
		'file and a search is a bulk read — which is why every result is offered whole and anything ' +
		'dropped is named in meta.omitted. Narrowing filters are applied against the in-memory metadata ' +
		'cache before any file is read, so a filter can reduce thousands of candidates to a few dozen at ' +
		'no I/O cost; what the pre-filter matched is reported in meta.scan, along with the staleness that ' +
		'cache-backed narrowing implies. A budget that empties mid-scan returns a truncated result with ' +
		'reason rate_limit rather than an error, because work already done is worth keeping. Lexical ' +
		'results are never presented as semantic: the provider and both modes are in meta.search.',
	...scopeExtension('search:read'),
	request: {
		body: { content: { 'application/json': { schema: searchTextRequestSchema } } },
		headers: z.object({ [REQUEST_DEADLINE_MS_HEADER]: requestDeadlineMsHeader.optional() }),
	},
	responses: {
		200: searchResponse(z.object({ results: resultList(textResultSchema) }), 'SearchTextResponse'),
		400: errorRefusal(400, ['INVALID_ARGUMENT'], 'A body that is not valid JSON, or a field this API does not accept.'),
		413: errorRefusal(413, ['RESULT_LIMIT_EXCEEDED', 'FILE_TOO_LARGE'], 'A budget above the published ceiling, or a body over the body limit.'),
		415: errorRefusal(415, ['UNSUPPORTED_MEDIA_TYPE'], 'A Content-Type other than application/json.'),
		429: errorRefusal(429, ['RATE_LIMITED'], 'The read budget or the concurrency cap refused on arrival.'),
		...SESSION_REFUSALS,
		503: errorRefusal(503, ['TRANSPORT_DISABLED'], 'The REST listener is switched off.'),
		500: errorRefusal(500, ['INTERNAL_ERROR'], 'A fault on this side.'),
	},
});

/** `POST /v1/search/metadata` — structured matching, core, zero file reads. */
export const metadataRoute = createRoute({
	method: 'post',
	path: '/v1/search/metadata',
	operationId: 'search_metadata',
	tags: ['search'],
	summary: 'Find notes by property or tag, without reading any file.',
	description:
		'The cheap path, and the one to reach for when the question is structured — "every note where ' +
		'status is active". Served entirely from the in-memory metadata cache, so meta.scan.files_read is ' +
		'0 and this is cheap under a swarm of agents. Returns identities and matching properties rather ' +
		'than note bodies, so a caller can page a large result set cheaply and then read only what it ' +
		'needs; there is deliberately no revision here, because nothing was read to hash. With neither a ' +
		'property nor tags this is a bounded, paged listing of the vault, which is a legitimate thing to ' +
		'want. The cache is eventually consistent, so a note whose frontmatter changed moments ago may be ' +
		'missing; that staleness is reported in meta.scan.',
	...scopeExtension('search:read'),
	request: {
		body: { content: { 'application/json': { schema: searchMetadataRequestSchema } } },
		headers: z.object({ [REQUEST_DEADLINE_MS_HEADER]: requestDeadlineMsHeader.optional() }),
	},
	responses: {
		200: searchResponse(z.object({ results: resultList(metadataResultSchema) }), 'SearchMetadataResponse'),
		400: errorRefusal(400, ['INVALID_ARGUMENT'], 'A body that is not valid JSON, an empty property name, or a field this API does not accept.'),
		413: errorRefusal(413, ['RESULT_LIMIT_EXCEEDED', 'FILE_TOO_LARGE'], 'A budget above the published ceiling, or a body over the body limit.'),
		415: errorRefusal(415, ['UNSUPPORTED_MEDIA_TYPE'], 'A Content-Type other than application/json.'),
		429: errorRefusal(429, ['RATE_LIMITED'], 'The read budget or the concurrency cap refused on arrival.'),
		...SESSION_REFUSALS,
		503: errorRefusal(503, ['TRANSPORT_DISABLED'], 'The REST listener is switched off.'),
		500: errorRefusal(500, ['INTERNAL_ERROR'], 'A fault on this side.'),
	},
});

/* ------------------------------------------------------------------------- *
 * Shared handler machinery
 * ------------------------------------------------------------------------- */

/** What a search route needs for one request, and must release afterwards. */
interface SearchScope {
	readonly requestId: string;
	readonly credentialId: string;
	readonly deadlineAtMs: number | null;
	readonly admission: SearchAdmission;
	readonly runtime: SearchRuntime;
	readonly now: () => number;
	/**
	 * The host's yield, wrapped.
	 *
	 * Carried on the scope rather than read off `services` at each use, so it is bound once per
	 * request and no handler ever holds a bare reference to a method on an injected object.
	 */
	readonly yieldToEventLoop: () => Promise<void>;
}

/**
 * Admit the request, or refuse it before any vault access.
 *
 * `expectedCost` is `1`, deliberately not a whole budget: it is the *expected* number of reads,
 * charged on arrival, and further reads are charged per read from the same handle. Charging the
 * per-request ceiling up front would refuse requests that would have been served and would make the
 * mid-scan stop unreachable.
 */
async function openScope(c: RouteContext, services: ResolvedAppServices): Promise<SearchScope> {
	const runtime = requireSearchRuntime(services.search);
	const caller = c.get('caller');
	// Wrapped, not passed by reference. `services.environment.now` is a method on an injected
	// object, and handing the bare reference to a callee that keeps it would detach it from its
	// receiver — which works today because these happen to be arrow functions, and breaks
	// silently the day one is not. Calling through the object costs nothing and cannot drift.
	const now = (): number => services.environment.now();
	const yieldToEventLoop = (): Promise<void> => services.yieldToEventLoop();

	const admission = await admitSearch(runtime, {
		credentialId: caller.identity.credentialId,
		expectedCost: 1,
		deadlineAtMs: caller.deadlineAtMs,
		now,
		yieldToEventLoop,
	});

	return {
		requestId: caller.requestId,
		credentialId: caller.identity.credentialId,
		deadlineAtMs: caller.deadlineAtMs,
		admission,
		runtime,
		now,
		yieldToEventLoop,
	};
}

/**
 * Name a mid-scan stop, so `meta.truncated` cannot be false while the answer is partial.
 *
 * **Warnings only — no omission.** The scan service already emits the omission, and a *better* one:
 * its own `meta.omitted` names the first candidate it could not read, with that note's real path
 * (`Alpha.md`), so a caller can go and look at it. An earlier draft here added a second omission
 * with a `*` sentinel for "the rest of the vault", which was vaguer than what the service had
 * already said and duplicated it. Two omissions for one stop, one of them less precise, is noise an
 * agent has to disambiguate.
 *
 * What this adds is the *prose*: `meta.omitted` says what was dropped, and `meta.warnings` is the
 * channel for the fact a caller cannot derive from the payload — that the results are a partial view
 * of the vault and roughly how long until more budget exists. `buildContentMeta` derives
 * `truncated` from the service's omission, so the honesty property holds without this function; what
 * this function buys is the caller being told what to do about it.
 */
function stopWarnings(admission: SearchAdmission): readonly string[] {
	const reason = admission.stopReason();
	if (reason === null) {
		return [];
	}
	if (reason === 'deadline') {
		return [
			'This search stopped at the request deadline, so the results are a partial view of the ' +
				'vault. Narrow the query with filters, or ask for a smaller page.',
		];
	}
	return [
		`This search stopped when the read budget ran out, and it is worth waiting about ` +
			`${String(admission.rateLimitOmission().retry_after_ms)}ms for more budget. The results are ` +
			'a partial view of the vault; narrow the query with filters, or retry once the budget refills.',
	];
}

/**
 * The provenance block for a core search route.
 *
 * `obsidian-core` and a null index revision, by definition: neither core route consults an index,
 * and that is exactly the pair of facts that lets a caller tell a lexical answer from a semantic one
 * without reading prose.
 *
 * The return type is written out rather than inferred. Without it, `degraded: false` widens to
 * `boolean`, which does not satisfy the schema's `z.literal(false)` — and the failure would appear
 * as an opaque "handler is not assignable to Handler" on the registration rather than as the field
 * mismatch it actually is.
 */
function coreProvenance(mode: 'text' | 'metadata'): {
	readonly requested_mode: 'text' | 'metadata';
	readonly used_mode: 'text' | 'metadata';
	readonly provider: 'obsidian-core';
	readonly index_revision: null;
	readonly degraded: false;
} {
	return { requested_mode: mode, used_mode: mode, provider: 'obsidian-core', index_revision: null, degraded: false };
}

/**
 * The response body for a search, with both provenance blocks attached.
 *
 * **Core builds the truncation fields, the adapter adds the search-specific ones.** Spreading
 * `buildContentMeta(...)` rather than hand-writing `truncated`, `returned_bytes`, `budget`, and
 * `omitted` means those four stay built in exactly one place, and the search blocks cannot be
 * serialised without them. `buildContentMeta` is in core and knows nothing about search, which is
 * the correct direction of ignorance: core owns the shared envelope, the adapter owns what is
 * specific to a route family.
 *
 * `chargeEnvelope` is what `successContent` applies, applied here too: this body is assembled
 * by hand so the two provenance blocks can ride along, and a response that skipped the charge
 * would be the one route family reporting a byte count it did not measure
 * (`docs/audit-repository.md` R-006).
 */
function searchBody(input: {
	readonly requestId: string;
	readonly results: readonly unknown[];
	readonly warnings: readonly string[];
	readonly report: BudgetReport;
	readonly omitted: readonly OmittedItem[];
	readonly nextCursor?: string;
	readonly mode: 'text' | 'metadata';
	readonly scan: ScanReport;
}) {
	return chargeEnvelope({
		ok: true as const,
		data: { results: input.results },
		meta: {
			...buildContentMeta(
				{
					requestId: input.requestId,
					...(input.warnings.length === 0 ? {} : { warnings: input.warnings }),
				},
				{
					report: input.report,
					omitted: input.omitted,
					...(input.nextCursor === undefined ? {} : { next_cursor: input.nextCursor }),
				},
			),
			search: coreProvenance(input.mode),
			scan: input.scan,
		},
	});
}

/**
 * The validated `filters` object, as core's `SearchFilterInput`.
 *
 * **Built member by member rather than passed through**, and the reason is
 * `exactOptionalPropertyTypes`: zod infers an absent optional as `path_prefix?: string | undefined`
 * while core declares `path_prefix?: string`. Handing one to the other is a type error, and both
 * available fixes are bad — widening core's declaration to admit an explicit `undefined` would let a
 * caller pass `{ path_prefix: undefined }` and have core read it as "no prefix" by accident, and a
 * cast would discard the one check standing between the document and the request.
 *
 * Rebuilding is also the honest reading: the caller sent JSON, an absent member is absent, and this
 * says so by leaving the key out rather than by writing `undefined` into it.
 */
function filtersFrom(parsed: z.infer<typeof textFiltersSchema> | undefined): SearchFilterInput | undefined {
	if (parsed === undefined) {
		return undefined;
	}
	return {
		...(parsed.path_prefix === undefined ? {} : { path_prefix: parsed.path_prefix }),
		...(parsed.tags === undefined ? {} : { tags: parsed.tags }),
		...(parsed.properties === undefined ? {} : { properties: parsed.properties }),
		...(parsed.modified_after === undefined ? {} : { modified_after: parsed.modified_after }),
	};
}

/* ------------------------------------------------------------------------- *
 * Mounting
 * ---------------------------------------------------------------------- */

/** Register all three search routes. */
export function registerSearchRoutes(mount: RouteMount, services: ResolvedAppServices): void {
	mount.app.openapi(
		{
			...textRoute,
			middleware: guardFor(
			mount.chain,
			deadlineRequirement('search:read'),
			mount.journal,
			mount.environment,
			'search_text',
		),
		},
		async (c) => {
			const scope = await openScope(c, services);
			try {
				// The value zod-openapi parsed *and* validated against the same schema that
				// generated the document. One declaration, two jobs.
				const request = c.req.valid('json');
				const filters = filtersFrom(request.filters);

				const assembly = await searchText(
					{
						query: request.query,
						// Conditional spread rather than `filters: filtersInput`, because core declares
						// `filters?: SearchFilterInput` and `exactOptionalPropertyTypes` treats an
						// explicit `undefined` as different from an absent key.
						...(filters === undefined ? {} : { filters }),
						max_response_bytes: request.max_response_bytes,
						max_results: request.max_results,
						...(request.cursor === undefined ? {} : { cursor: request.cursor }),
						vault_revision: services.runtime.vaultRevision(),
					},
					{
						vault: requireVault(services),
						matcher: scope.runtime.matcher,
						reads: scanBudgetFrom(scope.admission),
						cache: scope.runtime.textCache,
						normalise: services.pathNormaliser,
						now: scope.now,
						yieldToEventLoop: scope.yieldToEventLoop,
					},
				);

				services.sessions?.recordRead(scope.credentialId, null);
				return c.json(
					searchBody({
						requestId: scope.requestId,
						results: assembly.results,
						warnings: [...assembly.warnings, ...stopWarnings(scope.admission)],
						report: assembly.report,
						omitted: assembly.omitted,
						...(assembly.next_cursor === undefined ? {} : { nextCursor: assembly.next_cursor }),
						mode: 'text',
						scan: assembly.scan,
					}),
					200,
				);
			} finally {
				scope.admission.release();
			}
		},
	);

	mount.app.openapi(
		{
			...metadataRoute,
			middleware: guardFor(
			mount.chain,
			deadlineRequirement('search:read'),
			mount.journal,
			mount.environment,
			'search_metadata',
		),
		},
		async (c) => {
			const scope = await openScope(c, services);
			try {
				const request = c.req.valid('json');

				const assembly = await searchMetadata(
					{
						...(request.property === undefined ? {} : { property: request.property }),
						...(request.tags === undefined ? {} : { tags: request.tags }),
						max_response_bytes: request.max_response_bytes,
						max_results: request.max_results,
						...(request.cursor === undefined ? {} : { cursor: request.cursor }),
						vault_revision: services.runtime.vaultRevision(),
					},
					{
						vault: requireVault(services),
						reads: scanBudgetFrom(scope.admission),
						cache: scope.runtime.metadataCache,
						now: scope.now,
						yieldToEventLoop: scope.yieldToEventLoop,
					},
				);

				services.sessions?.recordRead(scope.credentialId, null);
				return c.json(
					searchBody({
						requestId: scope.requestId,
						results: assembly.results,
						warnings: [...assembly.warnings, ...stopWarnings(scope.admission)],
						report: assembly.report,
						omitted: assembly.omitted,
						...(assembly.next_cursor === undefined ? {} : { nextCursor: assembly.next_cursor }),
						mode: 'metadata',
						scan: assembly.scan,
					}),
					200,
				);
			} finally {
				scope.admission.release();
			}
		},
	);

}