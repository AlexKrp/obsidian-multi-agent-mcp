/**
 * `GET /v1/note?path=&include=` — "what is this note", in one call.
 *
 * ## Why this route exists at all
 *
 * docs/internal/api-contract.md, "Note reads": "`GET /v1/note?path=` answers 'what is this note' in **one
 * call**: content, revision, properties, tags, headings, and link counts. Sub-resources exist for
 * when more detail is needed, not as a prerequisite for understanding the note." So the default
 * response carries all six, and `/v1/note/structure`, `/v1/note/properties`, and
 * `/v1/revision` are cheaper *alternatives*, never prerequisites. An agent that wants to edit a
 * section reads this route once and has everything it needs.
 *
 * ## The snapshot guarantee, and how it is kept
 *
 * > Content and structure in a single response are derived from the same revision of the file.
 *
 * Every content and structure field below comes from `snapshotOf` in `note-read.ts`, which reads
 * the bytes once and derives the revision and the parse from that one string. `getStructure` is
 * never called. The one exception is the `links` block, which is a whole-vault graph query over
 * Obsidian's eventually-consistent index — permitted by docs/internal/concurrency.md, and labelled in the
 * payload itself with `source: "metadata_cache"` so an agent can see exactly which part of the
 * response the guarantee covers. `tests/contract/note.test.ts` proves the coherence with a fixture
 * whose cached structure deliberately disagrees with its bytes.
 *
 * ## What `include=metadata` means, and what absent means
 *
 * `include=metadata` returns properties, tags, headings, and link counts with **no body** — and no
 * `content` key at all, which is what distinguishes "you asked me not to send it" from "it did
 * not fit". Omitting `include` sends everything the budget allows. There is no third state and no
 * `include=all`: a caller who wants everything omits the parameter.
 *
 * ## The budget, and the one thing it must never do
 *
 * Parts are offered in a fixed order — properties, headings, tags, links, then the body — and each
 * is offered **whole**, except the body. When that does not fit, `content` is its first part,
 * `content_range` says which, a warning says where to go on, the note is named in `meta.omitted` with `reason: "max_bytes"` and
 * `relation: "content"`, and `meta.truncated` is derived true from that list. An agent that
 * receives a clipped note and no omission will quote it as the whole note.
 *
 * ## Declared scopes — REPORTED as an inference
 *
 * No document names scopes for this route. `src/core/auth/scopes.ts` records that the core routes
 * need `vault:read`, `links:read`, and `metadata:read` because they are not features; this route
 * returns note content (so `vault:read`) and link-graph counts (so `links:read`). It declares no
 * `metadata:read` because the `mtime` and `size` it reports are `stat` values about a file the
 * caller has already been authorised to read, not vault index metadata. **If the intended answer
 * is narrower, the fix is to this `x-scopes` extension and to `routeRequirement` below** —
 * check 5 of `task contract:check` accepts any scope in the canonical list.
 *
 * Note that `routeRequirement` is used rather than `coreRouteRequirement()`, which declares no
 * scopes. The document is the contract, so a scope published in it must be *enforced* by the check
 * chain; a route that declared a scope it did not check would tell an agent its credential is too
 * narrow when it is not. `GET /v1/capabilities`, `/v1/health`, and `/v1/audit` still use the
 * scope-less requirement — that divergence is theirs and is reported, not silently fixed here.
 *
 * ## Declared error responses
 *
 * - **400 `INVALID_PATH`** — the path failed the policy in `src/core/vault/paths.ts`.
 * - **400 `INVALID_ARGUMENT`** — a missing `path`, a malformed budget, or an `include` outside the
 *   accepted set, which the refusal names in `recovery.parameters`.
 * - **404 `NOTE_NOT_FOUND`** — the vault holds no note at that path, with a `search_metadata` hint.
 * - **413 `RESULT_LIMIT_EXCEEDED`** — `max_response_bytes` above the published ceiling.
 * - **503 `TRANSPORT_DISABLED`**, **500 `INTERNAL_ERROR`** — as everywhere.
 *
 * No 429: nothing here meters file reads yet. Declaring `RATE_LIMITED` for a limit nothing
 * enforces would invite an agent to write a back-off path for a condition that cannot occur —
 * `GET /v1/audit` reaches the same conclusion for the same reason.
 */

import { createRoute, z } from '@hono/zod-openapi';

import { budgetReport, createBudget, requireAcceptableByteBudget } from '../../../core/budget.js';
import { scopeExtension } from '../../../core/auth/scopes.js';
import { checkAll } from '../../../core/checks.js';
import { findSection, invalidOperation } from '../../../core/changes/operations.js';
import { successContent } from '../../../core/envelope.js';
import { requireVault, type ResolvedAppServices } from '../app.js';
import { contentEnvelope, errorRefusal, jsonBody, readonlyArray, SESSION_REFUSALS } from '../schema.js';
import { admitVaultRead } from './search-runtime.js';
import { guardFor, routeRequirement, type RouteMount } from './mount.js';
import {
	ACCEPTED_INCLUDES,
	advisoryWarnings,
	fitStructure,
	fittingEnd,
	frontMatterWarningListSchema,
	headingsOf,
	linkCountsFor,
	narrowProperties,
	noteHeadingListSchema,
	noteLinkCountsSchema,
	notePropertyMapSchema,
	noteQuerySchema,
	offer,
	partOmitted,
	requireNoteInclude,
	resolveNotePath,
	snapshotOf,
	tagsOf,
	type StructureCandidate,
} from './note-read.js';

/* ------------------------------------------------------------------------- *
 * Schema
 * ------------------------------------------------------------------------- */

/**
 * The note, as this route returns it.
 *
 * `content` is **optional and never null**, and every other field that can be dropped by a budget
 * is optional for the same reason. An absent key means "not returned, see `meta.omitted`"; an empty
 * string, an empty map, and an empty array mean "the note has none". `docs/internal/context-retrieval.md`
 * makes the same distinction for `omitted` entries, and collapsing the two is the failure this
 * whole envelope exists to prevent.
 */
const noteReadSchema = z
	.object({
		path: z.string().openapi({ description: 'The validated, normalised path that was read.' }),
		revision: z.string().openapi({
			description:
				'Content hash of the bytes in this response, usable as a write precondition. Every ' +
				'structure field here except `links` was parsed from those same bytes.',
		}),
		mtime: z.number().int().openapi({ description: 'Epoch milliseconds, from stat. Never a precondition.' }),
		size: z.number().int().nonnegative().openapi({ description: 'Bytes on disk, from stat.' }),
		properties: notePropertyMapSchema.optional().openapi({
			description: 'YAML frontmatter, narrowed to JSON. Absent when the budget refused it.',
		}),
		tags: readonlyArray(z.string()).optional().openapi({
			description: 'Distinct inline tag names, no leading #. Absent when the budget refused it.',
		}),
		headings: noteHeadingListSchema.optional().openapi({
			description:
				'ATX headings, each with a character offset into the note as stored — frontmatter ' +
				'included, whether or not `content` was returned. Absent when the budget refused it.',
		}),
		links: noteLinkCountsSchema.optional().openapi({
			description: 'Link counts from the cache-backed index. Absent when the budget refused it.',
		}),
		content: z.string().optional().openapi({
			description:
				'The note body, verbatim. When it does not fit, its first part, with content_range, and ' +
				'meta.omitted names this path with relation "content". Absent when include=metadata was asked ' +
				'for, or when not even one character fits.',
		}),
		content_range: z
			.object({ from: z.number().int().nonnegative(), to: z.number().int().nonnegative(), total: z.number().int().nonnegative() })
			.openapi('ContentRange')
			.optional()
			.openapi({
				description:
					'With content_from or section, or when the note did not fit: which characters `content` holds, and how many the note has. While `to` is ' +
					'less than `total`, ask again with content_from set to `to`. If `revision` changes on the way, start again. ' +
					'With section, `total` is where that section ends, so send section again too.',
			}),
		frontmatter_warnings: frontMatterWarningListSchema.openapi({
			description: 'Why the properties block could not be read as written. Never absent.',
		}),
	})
	.openapi('NoteRead');

/**
 * The route.
 *
 * `x-scopes` is present because the response carries vault content, and the extension is typed
 * `Scope[]` by `scopeExtension` so a typo is a compile error rather than a gate failure later.
 */
export const route = createRoute({
	method: 'get',
	path: '/v1/note',
	operationId: 'read_note',
	tags: ['notes'],
	summary: 'Read one note: content, revision, properties, tags, headings, and link counts.',
	description:
		'One call answers what a note is. Content and every structure field except `links` are ' +
		'derived from the same revision of the same bytes, so the response cannot describe a note ' +
		'that never existed. `links` is a whole-vault graph query over an eventually-consistent ' +
		'index and says so in its own `source` field. Pass include=metadata for the shape of a note ' +
		'without its body; omit it for everything. Each part of the payload is budgeted and anything ' +
		'not returned is named in meta.omitted. A note whose text is too long for one answer is read in ' +
		'parts with content_from, or one section of it with section.',
	...scopeExtension('vault:read', 'links:read'),
	request: { query: noteQuerySchema },
	responses: {
		200: {
			description: 'The note, with its truncation metadata.',
			...jsonBody(contentEnvelope(noteReadSchema, 'NoteResponse')),
		},
		400: errorRefusal(
			400,
			['INVALID_PATH', 'INVALID_ARGUMENT'],
			'A path that failed the path policy, or a query value this API does not accept. `include` accepts ' +
				`${ACCEPTED_INCLUDES}.`,
		),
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
 * ------------------------------------------------------------------------- */

/**
 * Register the route.
 *
 * Every feature toggle off, every credential absent, and this route still answers: note read is
 * core. It is registered unconditionally for the same reason every route here is — a capability
 * that vanished when something was off could not tell an agent it was off.
 */
export function registerNote(mount: RouteMount, services: ResolvedAppServices): void {
	mount.app.openapi(
		{
			...route,
			middleware: guardFor(
				mount.chain,
				routeRequirement('vault:read', 'links:read'),
				mount.journal,
				mount.environment,
				'read_note',
			),
		},
		async (c) => {
			const caller = c.get('caller');

			// Admission before any vault access, so a refused request costs one in-flight
			// slot rather than a link-graph copy. See `docs/internal/audit-hono-http.md` HTTP-002.
			const admission = await admitVaultRead(services, caller.identity.credentialId, caller.deadlineAtMs);
			try {
				const query = c.req.valid('query');

				const { include, path } = checkAll({
					max_response_bytes: () => requireAcceptableByteBudget(query.max_response_bytes),
					include: () => requireNoteInclude(query.include),
					path: () => resolveNotePath(query.path, services.pathNormaliser),
				});

				const vault = requireVault(services);
				// `GET /v1/note` runs the inbound walk but publishes no `max_inbound_rows` knob — that
				// field belongs only to the two operations that let a caller price a walk they
				// asked for. So the walk is charged against the page budget here, exactly as it
				// was before the split. The alternative, a fixed internal row limit, would be a
				// second ceiling nothing publishes.
				const budget = createBudget(query.max_response_bytes, query.max_results);

				// One read. `snapshotOf` returns the bytes, the revision of those bytes, and the
				// structure parsed out of them, so nothing below can reach for a second source.
				const snapshot = await snapshotOf(vault, path);
				if (query.content_from !== undefined || query.section !== undefined) {
					const { content } = snapshot;
					if (include !== undefined) {
						throw invalidOperation(
							'include=metadata leaves the text out, and content_from and section ask for it. Send one of them.',
							{ field: 'include' },
						);
					}
					const { start, end } =
						query.section === undefined
							? { start: 0, end: content.length }
							: findSection(content, query.section.split(' > '), 'section');
					const from = query.content_from ?? start;
					if (from < start || from > end) {
						throw invalidOperation(
							query.section === undefined
								? `The note has ${String(end)} characters, so nothing starts at ${String(from)}.`
								: `That section runs from ${String(start)} to ${String(end)}, so content_from cannot be ${String(from)}.`,
							{ field: 'content_from', total: end },
						);
					}
					const to = fittingEnd(budget, content.slice(0, end), from);
					const part = content.slice(from, to);
					services.sessions?.recordRead(caller.identity.credentialId, path);
					return c.json(
						successContent(
							{
								path: snapshot.path,
								revision: snapshot.revision,
								mtime: snapshot.file.mtime,
								size: snapshot.file.size,
								content: part,
								content_range: { from, to, total: end },
								frontmatter_warnings: snapshot.parsed.warnings,
							},
							{ requestId: caller.requestId },
							{
								report: budgetReport(offer(budget, part).budget),
								omitted: to < end ? [partOmitted(path, 'content', 'max_bytes')] : [],
							},
						),
						200,
					);
				}

				// The graph query is charged to the item budget before anything is serialised,
				// because a caller who cannot afford the walk must be told through `inbound: null`
				// rather than discovering it after the payload has been assembled.
				const links = await linkCountsFor(vault, path, budget);

				const narrowed = narrowProperties(snapshot.parsed.properties);
				const candidate: StructureCandidate = {
					properties: narrowed.properties,
					headings: headingsOf(snapshot.parsed),
					tags: tagsOf(snapshot.parsed),
					links: links.links,
					warnings: snapshot.parsed.warnings,
					unrepresentableProperties: narrowed.unrepresentable,
				};

				const fit = fitStructure(path, budget, candidate, links.inboundIncomplete);
				const omissions = [...fit.omitted];
				const warnings: string[] = [...advisoryWarnings({
					inboundIncomplete: links.inboundIncomplete,
					unrepresentableProperties: narrowed.unrepresentable,
					frontmatterWarnings: snapshot.parsed.warnings,
				})];

				// The body last, and only when it was asked for. `include=metadata` is a decision,
				// not an omission: the caller did not ask for the bytes, so naming the note as
				// dropped would be inventing a fact about their request.
				let finalBudget = fit.budget;
				let body: string | undefined;
				let bodyEnd: number | undefined;
				if (include === undefined) {
					const taken = offer(fit.budget, snapshot.content);
					if (taken.taken) {
						body = snapshot.content;
						finalBudget = taken.budget;
					} else {
						omissions.push(partOmitted(path, 'content', taken.reason ?? 'max_bytes'));
						const total = snapshot.content.length;
						const to = fittingEnd(fit.budget, snapshot.content, 0);
						if (to > 0) {
							body = snapshot.content.slice(0, to);
							bodyEnd = to;
							finalBudget = offer(fit.budget, body).budget;
						}
						warnings.push(
							to > 0
								? `This is only the first part of the text, ${String(to)} of ${String(total)} characters. Go on with content_from=${String(to)}, or read one section with section.`
								: 'The text does not fit in one answer. Read one section with section, or all of it in parts with content_from, starting at 0.',
						);
					}
				}

				services.sessions?.recordRead(caller.identity.credentialId, path);
				return c.json(
					successContent(
						{
							path: snapshot.path,
							revision: snapshot.revision,
							mtime: snapshot.file.mtime,
							size: snapshot.file.size,
							...(fit.properties === undefined ? {} : { properties: fit.properties }),
							...(fit.headings === undefined ? {} : { headings: fit.headings }),
							...(fit.tags === undefined ? {} : { tags: fit.tags }),
							...(fit.links === undefined ? {} : { links: fit.links }),
							...(body === undefined ? {} : { content: body }),
							...(bodyEnd === undefined ? {} : { content_range: { from: 0, to: bodyEnd, total: snapshot.content.length } }),
							frontmatter_warnings: snapshot.parsed.warnings,
						},
						{ requestId: caller.requestId, ...(warnings.length === 0 ? {} : { warnings }) },
						{ report: budgetReport(finalBudget), omitted: omissions },
					),
					200,
				);
			} finally {
				admission.release();
			}
		},
	);
}