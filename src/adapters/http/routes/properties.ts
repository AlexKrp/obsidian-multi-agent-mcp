/**
 * `GET /v1/note/properties?path=` — the note's YAML frontmatter, and nothing else.
 *
 * ## Why narrowing happens here, and what it would mean not to
 *
 * `CachedMetadata.frontmatter` is declared `Record<string, any>` in `obsidian.d.ts`. That is the
 * third party's typing, and it is why `src/core/vault/ports.ts` exports `propertyString`,
 * `propertyNumber`, `propertyBoolean`, and `propertyStringList` "for exactly this" reason. This is
 * the route where that matters most, because it is the route whose entire payload *is* property
 * values: there is nowhere else in a response for an un-narrowed `any` to hide, and no body beside
 * it that would make a mistyped read obvious.
 *
 * `narrowProperties` therefore sends every scalar through those four functions and every container
 * through recursion, and reports — rather than absorbs — the values JSON cannot represent. A YAML
 * date reaches this route as a JavaScript `Date`; `JSON.stringify` would render it as an ISO string
 * the author never wrote, which is the silent coercion this repository treats as a defect in a
 * different form every time it finds one.
 *
 * ## The snapshot guarantee
 *
 * Properties are parsed from the bytes this request read, in the same `parseNote` call as every
 * other note read, and `revision` is the hash of those same bytes. A response whose properties
 * describe a different revision than its content is impossible here for the same reason it is
 * impossible on `/v1/note`: there is only one source and the port makes mixing them visible.
 *
 * ## `frontmatter_present`, and why this route is not simply `properties`
 *
 * Three notes look identical if all you return is an empty map: one with no `---` block, one with
 * an empty block, and one whose block could not be parsed. They are not the same note, and
 * `docs/internal/write-model.md`'s `set_properties` behaves differently against each. So this route reports
 * whether a block was present and, when it could not be read, why —
 * `readProperties` yields salvaged top-level scalars plus a `unparseable` warning rather than
 * discarding a block the agent was trying to read, which is the same trade `markdown.ts` makes.
 *
 * ## Budgeted, like the other two structure routes
 *
 * The property map is the one field on these routes a caller cannot bound by asking for less of
 * something else, so it is offered against `max_response_bytes` and, if it does not fit, is **absent** and
 * the note is named in `meta.omitted`. An absent `properties` and an empty `properties` are
 * different answers and the schema keeps them distinguishable.
 *
 * ## Declared scopes — REPORTED as an inference
 *
 * `vault:read` only. Unlike `/v1/note` and `/v1/note/structure`, this route reports **no link
 * counts**, so there is no graph query and no reason to require `links:read` — narrowing a
 * credential's authority to what a route actually returns is the whole point of the scope list.
 *
 * ## Declared error responses
 *
 * 400 `INVALID_PATH` or `INVALID_ARGUMENT`, 404 `NOTE_NOT_FOUND`,
 * 413 `RESULT_LIMIT_EXCEEDED`, 503 `TRANSPORT_DISABLED`, 500 `INTERNAL_ERROR`.
 */
import { createRoute, z } from '@hono/zod-openapi';

import { budgetReport, createBudget, omitted, requireAcceptableByteBudget } from '../../../core/budget.js';
import { scopeExtension } from '../../../core/auth/scopes.js';
import { checkAll } from '../../../core/checks.js';
import { successContent } from '../../../core/envelope.js';
import { requireVault, type ResolvedAppServices } from '../app.js';
import { contentEnvelope, errorRefusal, jsonBody, SESSION_REFUSALS } from '../schema.js';
import { admitVaultRead } from './search-runtime.js';
import { guardFor, routeRequirement, type RouteMount } from './mount.js';
import {
	advisoryWarnings,
	frontMatterWarningListSchema,
	narrowProperties,
	notePropertyMapSchema,
	offer,
	resolveNotePath,
	snapshotOf,
	propertiesQuerySchema,
} from './note-read.js';

/* ------------------------------------------------------------------------- *
 * Schema
 * ------------------------------------------------------------------------- */

/**
 * The body.
 *
 * Four fields. `frontmatter_present` and `frontmatter_warnings` are never absent, because they
 * describe the *parse* rather than the note: a caller must be able to learn that a note's
 * frontmatter is broken even when nothing fitted. `properties` is optional for the budget reason
 * above.
 */
const notePropertiesSchema = z
	.object({
		path: z.string().openapi({ description: 'The validated, normalised path that was read.' }),
		revision: z.string().openapi({
			description:
				'Content hash of the bytes these properties were parsed from, so it is a valid ' +
				'write precondition for the note it describes.',
		}),
		frontmatter_present: z.boolean().openapi({
			description:
				'Whether a closed --- properties block opened on the first line. False means "no ' +
				'properties block", which differs from an empty block and from a block that could ' +
				'not be parsed.',
		}),
		properties: notePropertyMapSchema.optional().openapi({
			description:
				'Frontmatter narrowed to JSON. Values that JSON cannot represent are null, and the ' +
				'count of them appears in meta.warnings. Absent when the budget refused the map.',
		}),
		frontmatter_warnings: frontMatterWarningListSchema.openapi({
			description: 'Why the properties block could not be read as written. Never absent.',
		}),
	})
	.openapi('NoteProperties');

/**
 * The route.
 */
export const route = createRoute({
	method: 'get',
	path: '/v1/note/properties',
	operationId: 'read_note_properties',
	tags: ['notes'],
	summary: 'Report a note\u2019s YAML frontmatter, narrowed to JSON.',
	description:
		'Properties only, parsed from the bytes this request read rather than from the ' +
		'eventually-consistent metadata cache, so they describe the same revision of the note as ' +
		'the `revision` beside them. Reports whether a properties block was present and, when it ' +
		'could not be read as written, why. Values JSON cannot represent are returned as null and ' +
		'counted in meta.warnings; the whole map is budgeted and is absent rather than partial if ' +
		'it does not fit.',
	...scopeExtension('vault:read'),
	request: { query: propertiesQuerySchema },
	responses: {
		200: {
			description: 'The note\u2019s properties, with its truncation metadata.',
			...jsonBody(contentEnvelope(notePropertiesSchema, 'NotePropertiesResponse')),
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
export function registerNoteProperties(mount: RouteMount, services: ResolvedAppServices): void {
	mount.app.openapi(
		{
			...route,
			middleware: guardFor(
				mount.chain,
				routeRequirement('vault:read'),
				mount.journal,
				mount.environment,
				'read_note_properties',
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
				// No `linkCountsFor` here, so the item budget is never spent and never constrained:
				// this route answers no graph question, and charging it for one it did not ask would
				// make `max_results` mean two different things across the four note routes.
				const budget = createBudget(query.max_response_bytes, query.max_results);
				const snapshot = await snapshotOf(vault, path);

				const narrowed = narrowProperties(snapshot.parsed.properties);
				const taken = offer(budget, narrowed.properties);
				const omissions = taken.taken ? [] : [omitted(path, taken.reason ?? 'max_bytes', 'properties')];

				const warnings = advisoryWarnings({
					inboundIncomplete: false,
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
							...(taken.taken ? { properties: narrowed.properties } : {}),
							frontmatter_warnings: snapshot.parsed.warnings,
						},
						{ requestId: caller.requestId, ...(warnings.length === 0 ? {} : { warnings }) },
						{ report: budgetReport(taken.budget), omitted: omissions },
					),
					200,
				);
			} finally {
				admission.release();
			}
		},
	);
}