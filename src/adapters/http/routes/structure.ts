/**
 * `GET /v1/note/structure?path=` — the shape of a note, with no body.
 *
 * ## What this route is for
 *
 * `/v1/note?include=metadata` answers the same question with the same fields. This route exists
 * because the two answer slightly different ones: `/v1/note` is a *budgeted* read that may hand
 * back a subset, and a caller that has to reason about whether it received the whole note has to
 * check `meta.truncated` before using it. A route whose answer is "the shape of this note, with
 * every shape field budgeted and anything refused named" is still budgeted — the property map is
 * the one field a caller cannot bound by choosing a smaller `max_results` — so the honest difference
 * is smaller than it looks, and it is stated here rather than left for an agent to discover.
 *
 * What this route genuinely does not carry is `content`, `mtime`, and `size`. A body needs its stat
 * values beside it; nothing here does, so nothing here reports them, and `include=metadata` on
 * `/v1/note` is therefore a strict superset of this response.
 *
 * ## The snapshot guarantee
 *
 * Properties, headings, and tags are parsed from the bytes this request read, in one `parseNote`
 * call, and `revision` is the hash of those same bytes — the guarantee docs/internal/concurrency.md states
 * and docs/internal/api-contract.md quotes. The `links` block is the cache-backed exception, it is labelled
 * with its own `source` field, and `note-read.ts` explains why the two are kept apart rather than
 * blended into one "structure".
 *
 * ## Declared scopes — REPORTED as an inference
 *
 * `vault:read` and `links:read`: structure comes from the note's own content, and `links` is a
 * whole-vault graph query over the metadata cache. No document names scopes for this route;
 * `src/core/auth/scopes.ts` records only that the core routes need `vault:read`, `links:read`, and
 * `metadata:read` between them.
 *
 * ## Declared error responses
 *
 * 400 `INVALID_PATH` or `INVALID_ARGUMENT`, 404 `NOTE_NOT_FOUND`,
 * 413 `RESULT_LIMIT_EXCEEDED`, 503 `TRANSPORT_DISABLED`, 500 `INTERNAL_ERROR`.
 */
import { createRoute, z } from '@hono/zod-openapi';

import { budgetReport, createBudget, requireAcceptableByteBudget } from '../../../core/budget.js';
import { scopeExtension } from '../../../core/auth/scopes.js';
import { checkAll } from '../../../core/checks.js';
import { successContent } from '../../../core/envelope.js';
import { requireVault, type ResolvedAppServices } from '../app.js';
import { contentEnvelope, errorRefusal, jsonBody, SESSION_REFUSALS } from '../schema.js';
import { admitVaultRead } from './search-runtime.js';
import { guardFor, routeRequirement, type RouteMount } from './mount.js';
import {
	advisoryWarnings,
	fitStructure,
	frontMatterWarningListSchema,
	headingsOf,
	linkCountsFor,
	narrowProperties,
	noteHeadingListSchema,
	noteLinkCountsSchema,
	notePropertyMapSchema,
	noteTagListSchema,
	resolveNotePath,
	snapshotOf,
	structureQuerySchema,
	tagsOf,
	type StructureCandidate,
} from './note-read.js';

/* ------------------------------------------------------------------------- *
 * Schema
 * ------------------------------------------------------------------------- */

/**
 * The body.
 *
 * `properties`, `headings`, `tags`, and `links` are optional because the budget can refuse them, and
 * an omitted field is **absent** rather than empty — `{}` means "this note has no properties" and
 * absent means "not returned, see `meta.omitted`". Collapsing those two is the confusion this whole
 * envelope exists to prevent, so the schema keeps them distinguishable.
 *
 * `frontmatter_present` exists because "no properties block", "an empty block", and "a block that
 * could not be parsed" are three different notes, and a caller that cannot tell them apart will
 * eventually write to the wrong one. `frontmatter_warnings` says which happened.
 */
const noteStructureSchema = z
	.object({
		path: z.string().openapi({ description: 'The validated, normalised path that was read.' }),
		revision: z.string().openapi({
			description:
				'Content hash of the bytes this structure was parsed from, so it is a valid write ' +
				'precondition for the revision it describes.',
		}),
		frontmatter_present: z.boolean().openapi({
			description:
				'Whether a closed --- properties block opened on the first line. False means "no ' +
				'properties block", which is a different answer from "an empty block" and from "a ' +
				'block that could not be parsed" — see frontmatter_warnings.',
		}),
		properties: notePropertyMapSchema.optional().openapi({
			description: 'YAML frontmatter, narrowed to JSON. Absent when the budget refused it.',
		}),
		tags: noteTagListSchema.optional().openapi({
			description: 'Distinct inline tag names, no leading #. Absent when the budget refused it.',
		}),
		headings: noteHeadingListSchema.optional().openapi({
			description:
				'ATX headings, each with a character offset into the note as stored, frontmatter ' +
				'included. Fenced code is skipped. Absent when the budget refused the list.',
		}),
		links: noteLinkCountsSchema.optional().openapi({
			description: 'Link counts from the cache-backed index. Absent when the budget refused it.',
		}),
		frontmatter_warnings: frontMatterWarningListSchema.openapi({
			description: 'Why the properties block could not be read as written. Never absent.',
		}),
	})
	.openapi('NoteStructure');

/**
 * The route.
 */
export const route = createRoute({
	method: 'get',
	path: '/v1/note/structure',
	operationId: 'read_note_structure',
	tags: ['notes'],
	summary: 'Report a note\u2019s properties, tags, headings, and link counts, with no body.',
	description:
		'Structure parsed from the bytes this request read, never from the eventually-consistent ' +
		'metadata cache, so it describes the same revision of the note as the `revision` beside it. ' +
		'The `links` block is the one cache-backed field and declares its own source. Takes max_response_bytes ' +
		'and max_results: the property map is the one field a caller cannot bound by asking for less, ' +
		'so it is budgeted, and anything not returned is named in meta.omitted rather than returned ' +
		'empty.',
	...scopeExtension('vault:read', 'links:read'),
	request: { query: structureQuerySchema },
	responses: {
		200: {
			description: 'The note\u2019s structure, with its truncation metadata.',
			...jsonBody(contentEnvelope(noteStructureSchema, 'NoteStructureResponse')),
		},
		400: errorRefusal(400, ['INVALID_PATH', 'INVALID_ARGUMENT'], 'A path that failed the path policy, or a missing one.'),
		404: errorRefusal(404, ['NOTE_NOT_FOUND'], 'The vault holds no note at that path.'),
		413: errorRefusal(413, ['RESULT_LIMIT_EXCEEDED'], 'A budget above the published ceiling.'),
		429: errorRefusal(429, ['RATE_LIMITED'], 'The read budget or the in-flight cap refused on arrival.'),
		...SESSION_REFUSALS,
		503: errorRefusal(503, ['TRANSPORT_DISABLED'], 'The REST listener is switched off.'),
		500: errorRefusal(500, ['INTERNAL_ERROR'], 'A fault on this side.'),
	},
});

/* ------------------------------------------------------------------------- *
 * Mounting
 *  */

/**
 * Register the route.
 *
 * Core, so registered unconditionally.
 */
export function registerNoteStructure(mount: RouteMount, services: ResolvedAppServices): void {
	mount.app.openapi(
		{
			...route,
			middleware: guardFor(
				mount.chain,
				routeRequirement('vault:read', 'links:read'),
				mount.journal,
				mount.environment,
				'read_note_structure',
			),
		},
		async (c) => {
			const caller = c.get('caller');

			// Admission before any vault access, so a refused request costs one in-flight
			// slot rather than a link-graph copy. See `docs/internal/audit-hono-http.md` HTTP-002.
			const admission = await admitVaultRead(services, caller.identity.credentialId, caller.deadlineAtMs);
			try {
				const query = c.req.valid('query');

				const { path } = checkAll({
					max_response_bytes: () => requireAcceptableByteBudget(query.max_response_bytes),
					path: () => resolveNotePath(query.path, services.pathNormaliser),
				});

				const vault = requireVault(services);
				const snapshot = await snapshotOf(vault, path);

				// Two budgets, because the walk is work and the response is a page. The walk is
				// charged before anything is serialised, so a caller who cannot afford it learns it
				// from `inbound: null` — but it is charged against `max_inbound_rows`, not against the
				// `max_results` they asked for. One budget serving both meant asking for more items
				// silently raised the walk ceiling, and capping the walk silently capped the page.
				const page = createBudget(query.max_response_bytes, query.max_results);
				const walk = createBudget(query.max_response_bytes, query.max_inbound_rows);
				const links = await linkCountsFor(vault, path, walk);

				const narrowed = narrowProperties(snapshot.parsed.properties);
				const candidate: StructureCandidate = {
					properties: narrowed.properties,
					headings: headingsOf(snapshot.parsed),
					tags: tagsOf(snapshot.parsed),
					links: links.links,
					warnings: snapshot.parsed.warnings,
					unrepresentableProperties: narrowed.unrepresentable,
				};

				const fit = fitStructure(path, page, candidate, links.inboundIncomplete);
				const warnings = advisoryWarnings({
					inboundIncomplete: links.inboundIncomplete,
					unrepresentableProperties: narrowed.unrepresentable,
					frontmatterWarnings: snapshot.parsed.warnings,
				});

				services.sessions?.recordRead(caller.identity.credentialId, path);
				return c.json(
					successContent(
						{
							path: snapshot.path,
							revision: snapshot.revision,
							frontmatter_present: snapshot.parsed.frontMatter.present,
							...(fit.properties === undefined ? {} : { properties: fit.properties }),
							...(fit.headings === undefined ? {} : { headings: fit.headings }),
							...(fit.tags === undefined ? {} : { tags: fit.tags }),
							...(fit.links === undefined ? {} : { links: fit.links }),
							frontmatter_warnings: snapshot.parsed.warnings,
						},
						{ requestId: caller.requestId, ...(warnings.length === 0 ? {} : { warnings }) },
						{ report: budgetReport(fit.budget), omitted: fit.omitted },
					),
					200,
				);
			} finally {
				admission.release();
			}
		},
	);
}