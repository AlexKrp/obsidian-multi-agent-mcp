/**
 * The search decision on the wire: what was asked, what answered, and what it cost.
 *
 * ## Why one module, and why here
 *
 * `docs/internal/search.md` defines three search endpoints over one idea, and a fourth reports on all
 * three. They share a response envelope no other route has, one provenance vocabulary, and one
 * cursor. Declared per route they would be four spellings of one thing and — worse for a
 * repository whose first priority is a durable contract — four *components* with the same name in
 * the generated document, which is a schema an agent cannot choose between. `routes/note-read.ts`
 * made this argument for the transport block and the resolution is the same: one declaration, here,
 * imported by each route.
 *
 * It was `routes/search-read.ts` until the budget fields moved out. What remained here was not a
 * route's private vocabulary — it was shared by three routes — so it left the `routes/` directory
 * entirely. A module other routes import is not a route, and keeping it there meant every consumer
 * reached sideways into a directory named for a step in the request lifecycle.
 *
 * `cursor` is here rather than in `budget.ts` because only `/v1/search` paginates today.
 * `src/core/cursor.ts` owns the encoding; this is its wire form. If context assembly starts
 * paginating, this is the seam that moves.
 *
 * ## `SearchMeta` extends `ContentMeta` rather than replacing it
 *
 * `docs/internal/search.md` publishes `meta.search` and `meta.scan`, and the shared `contentMetaSchema` has
 * no room for either. Both alternatives were worse:
 *
 * - **Adding them to `ContentMeta`** would put a `scan` block in the contract for every
 *   content-bearing response, including `GET /v1/note`, where no scan ever runs. `src/types.ts`
 *   records why: "a field that can never vary is not information; it teaches an agent to read it
 *   without checking whether it was there."
 * - **Leaving them in `data`** would put provenance about the response inside the payload the
 *   caller asked for, where it competes with the results for the byte budget.
 *
 * So it extends: every `ContentMeta` field is still present and still required, and the two
 * search-specific blocks sit beside them. One envelope, still.
 *
 * Both blocks are **required**. `search` because `docs/internal/search.md`'s central rule — lexical results
 * are never presented as semantic — cannot be honoured by a caller who is not told which mode
 * answered. `scan` because a caller reasoning about cost needs it on every response.
 *
 * ## No `obsidian` import
 *
 * Nothing here names an Obsidian type, which is what lets the adapter bundle and test with no
 * editor running.
 */

import { z } from '@hono/zod-openapi';

import { maxBytesQueryField } from './budget.js';
import { contentMetaSchema, readonlyArray } from './schema.js';

/* ------------------------------------------------------------------------- *
 * Pagination
 * ------------------------------------------------------------------------- */

/** `cursor`, opaque in both directions. */
export const cursorField = z
	.string()
	.optional()
	.openapi({
		description:
			'Opaque cursor from a previous response, echoed back verbatim. Never parse it. Absent on the first page.',
		example: 'eyJ2IjpbMSwyXSwicCI6MTd9',
	});

/** The query parameters of a GET route that answers in pages. */
export const pageFields = {
	max_response_bytes: maxBytesQueryField,
	max_results: z.coerce.number().int().min(1).optional().default(100).openapi({
		description: 'Most entries one page may hold. The rest follow with meta.next_cursor.',
	}),
	cursor: cursorField,
};

/* ------------------------------------------------------------------------- *
 * `meta.search`
 * ------------------------------------------------------------------------- */

/**
 * The retrieval strategies v1 serves.
 *
 * Two, both answered by Obsidian itself. `semantic` is deliberately **absent** rather than declared
 * and gated: an earlier draft listed it so an agent asking for semantic search would be told it was
 * unavailable, and that cost more than it saved. A contract or status entry for a capability this
 * version cannot enable invites a caller to plan around it, and `OPERATION_NOT_FOUND` at call time is
 * a worse experience than the endpoint not existing — a caller reading `/v1/capabilities` sees no
 * such feature and never tries.
 *
 * Adding `semantic` later is additive: a new path, a new value in these sets, and the guarantee that
 * lexical results are never presented as semantic becomes enforceable rather than aspirational.
 */
export const SEARCH_MODES = ['text', 'metadata'] as const;

export type SearchMode = (typeof SEARCH_MODES)[number];

/**
 * What can answer a search.
 *
 * One member, and the closed set is the point. `docs/internal/search.md`'s central rule is that lexical
 * results are never presented as semantic, and the only way an agent can honour that without parsing
 * prose is a set it can switch on. `obsidian-core` means no index was involved.
 */
export const SEARCH_PROVIDERS = ['obsidian-core'] as const;

export type SearchProvider = (typeof SEARCH_PROVIDERS)[number];

/**
 * Which mode was asked for, which answered, and what produced the answer.
 *
 * `provider` is a literal rather than a string because `docs/internal/search.md`'s rule is that lexical
 * results are never presented as semantic, and the only way an agent can honour that without
 * parsing prose is a closed set it can switch on. `obsidian-core` means no index was involved.
 *
 * `used_mode` is separate from `requested_mode` rather than implied by it. They are equal on every
 * response this build can produce, because a mode this build cannot serve is not offered at all.
 * Published anyway: the day one differs — a fallback, or a provider answering in another mode — an
 * agent needs to see it without a contract change, and adding a field later would be the breaking
 * change.
 */
export const searchBlockSchema = z
	.object({
		requested_mode: z.enum(SEARCH_MODES).openapi({ description: 'The mode named in the request path.' }),
		used_mode: z.enum(SEARCH_MODES).openapi({
			description:
				'The mode that produced these results. Equal to requested_mode on every response ' +
				'this build can produce: an unavailable mode fails with a typed error rather than ' +
				'silently answering with another one.',
		}),
		provider: z.enum(SEARCH_PROVIDERS).openapi({
			description:
				'`obsidian-core` means no index was involved, which is how a caller tells a fast ' +
				'lexical answer from a semantic one without reading prose.',
		}),
		index_revision: z.string().nullable().openapi({
			description:
				'The semantic index revision these results were served from, or null when no index was ' +
				'involved — which is the ordinary case for a lexical search.',
		}),
		degraded: z.literal(false).openapi({
			description:
				'Whether the answer is worse than what was asked for. Always false, because a degraded ' +
				'answer fails with a typed error instead. Published so a caller can assert on it and ' +
				'be proven right when this API grows a fallback.',
		}),
	})
	.openapi('SearchProvenance');

/* ------------------------------------------------------------------------- *
 * `meta.scan`
 * ------------------------------------------------------------------------- */

/**
 * What one request considered, what it read, and what it returned from.
 *
 * Mirrors `ScanReport` in `src/core/search/scan.ts` field for field. The correspondence is
 * *checked* by `tests/contract/search.test.ts` rather than trusted: a `ScanReport` member with no
 * schema field would be a fact the service computed and the contract silently dropped, which is
 * the drift `AGENTS.md`'s first priority exists to prevent.
 *
 * `files_read` is `0` on a cache hit and `0` for metadata search, which costs no reads at all.
 * That is the honest number rather than a flattering one: the scan really did read nothing.
 */
export const scanBlockSchema = z
	.object({
		files_considered: z.number().int().nonnegative().openapi({
			description: 'Candidates the pre-filter left, after the per-request file ceiling.',
		}),
		files_read: z.number().int().nonnegative().openapi({
			description: 'File reads this request performed. 0 on a cache hit, and 0 for metadata search.',
		}),
		files_matched: z.number().int().nonnegative().openapi({
			description:
				'Notes that matched, on every page together. When the search stopped early it counts only ' +
				'the notes judged so far.',
		}),
		resume_at: z.string().optional().openapi({
			description:
				'Present when a text search stopped before reading every candidate. Send the same request ' +
				'with this value as resume_at to search the rest. Absent when nothing is left to read.',
		}),
		retry_after_ms: z.number().int().positive().optional().openapi({
			description:
				'How long to wait before resuming, so that the reads still needed are affordable. Absent ' +
				'when there is no need to wait.',
		}),
		pre_filter: z.string().optional().openapi({
			description:
				'What narrowed the candidate set, readable without parsing prose: ' +
				'`properties.status=active`, `path_prefix=Projects/`. Absent when nothing narrowed, ' +
				'which is the "drop the filters for exactness" case.',
		}),
		pre_filter_stale: z.boolean().optional().openapi({
			description:
				'Text search only. True when a tag or property filter ran, so the answer can miss a file whose ' +
				'properties changed since Obsidian indexed it. Absent otherwise. Metadata search always answers from that index.',
		}),
		unindexed: z.number().int().nonnegative().optional().openapi({
			description:
				'Candidates the metadata cache held no entry for, excluded by a filter because there ' +
				'was nothing to judge them against.',
		}),
		elapsed_ms: z.number().int().nonnegative().openapi({
			description: 'Wall time this request spent. Zero on a cache hit, because no scan ran.',
		}),
		result_cache: z
			.enum(['hit', 'miss'])
			.openapi({ description: 'Whether the ranked set came from the shared cache.' }),
	})
	.openapi('SearchScan');

/* ------------------------------------------------------------------------- *
 * The envelope
 * ------------------------------------------------------------------------- */

/** `ContentMeta` plus the two blocks above, as one `meta` object. */
/** Its own block, so a word search can never be typed as a semantic one. */
export const semanticMetaSchema = contentMetaSchema.extend({
	search: z
		.object({
			requested_mode: z.literal('semantic'),
			used_mode: z.literal('semantic'),
			provider: z.literal('smart-connections'),
			index_revision: z.null().openapi({ description: 'Always null: Smart Connections has no revision for its index.' }),
			degraded: z.literal(false),
		})
		.openapi('SemanticProvenance'),
	scan: scanBlockSchema,
});

/** Dataview reads notes on its own, so an answer says how many of them it has not caught up with. */
export const dataviewMetaSchema = contentMetaSchema.extend({
	search: z
		.object({
			requested_mode: z.literal('dataview'),
			used_mode: z.literal('dataview'),
			provider: z.literal('dataview'),
			index_revision: z.string().openapi({ description: "Dataview's own number for its index. It goes up when a note is read again." }),
			degraded: z.literal(false),
		})
		.openapi('DataviewProvenance'),
	index: z
		.object({
			notes: z.number().int().nonnegative().openapi({ description: 'Notes in the vault.' }),
			behind: z.number().int().nonnegative().openapi({
				description: 'Notes whose newest text Dataview has not read yet. What the answer says about them can be old.',
			}),
		})
		.openapi('DataviewIndex'),
});

export const searchMetaSchema = contentMetaSchema.extend({
	search: searchBlockSchema,
	scan: scanBlockSchema,
});

/**
 * The search response envelope.
 *
 * Not reused from `schema.ts` because `contentEnvelope` hardcodes the shared `contentMetaSchema`,
 * and a search response must not be *describable* without `search` and `scan` — otherwise the
 * contract would permit a response that omits the provenance the whole endpoint exists to publish.
 */
export function searchEnvelope<T extends z.ZodType, M extends z.ZodType = typeof searchMetaSchema>(
	data: T,
	name: string,
	meta: M = searchMetaSchema as unknown as M,
) {
	return z
		.object({
			ok: z.literal(true),
			data,
			meta,
		})
		.openapi(name);
}

/** A list of search results. */
export const resultList = <T extends z.ZodType>(element: T) => readonlyArray(element);