/**
 * `GET /v1/note/links?path=&direction=out|in|both` — one note's place in the link graph.
 *
 * ## Two sources, kept visibly apart
 *
 * docs/internal/api-contract.md:
 *
 * > `links` is the one field sourced from the metadata cache, and it declares that as
 * > `"source": "metadata_cache"`. Counting inbound links means scanning the whole
 * > forward-link table, because Obsidian keys it by source and exposes no backlink
 * > helper; that scan is budgeted and its truncation is declared.
 *
 * This route is that statement made into an endpoint, and it has to say the same thing about a
 * *list* rather than a count, so the separation is structural rather than a field:
 *
 * - **`outbound` and `unresolved` come from the bytes this request read**, its text and its
 *   properties. They are parsed by `readOutboundLinks` and `readPropertyLinks` in
 *   `src/core/vault/markdown.ts`, which return what the note writes, and each target is then
 *   resolved through `resolveLink` against the vault. The response describes a note that exists exactly as it was read, whatever the cache currently
 *   believes — and `tests/contract/links.test.ts` proves it with a fixture whose cached links
 *   disagree with its own body.
 * - **`inbound` comes from the whole forward-link table**, because there is no other way to get
 *   it: `metadataCache.resolvedLinks` is keyed by source, and Obsidian exposes no backlink helper.
 *   That makes it a cache-backed, eventually-consistent answer about the vault rather than about
 *   the bytes.
 *
 * So unlike `/v1/note`, this route cannot carry a single `source` field for the whole payload: two
 * of its three parts are content-derived and one is not. Each part is therefore individually
 * optional, which also carries the "not requested" and "could not be afforded" distinctions. The
 * schema descriptions say which is which, because an agent cannot infer it from a list's presence.
 *
 * ## Resolution is a vault-wide question, and the source path is load-bearing
 *
 * `StructureReader.resolveLink(linkpath, sourcePath)` is the only resolver this API has, and it
 * takes the path of the file the link appeared in **because Obsidian resolves relative to it**:
 * `[[Beta]]` written in `Notes/` and at the root can name two different notes. Dropping the
 * argument would silently assume the root, so it is passed from the snapshot path rather than
 * from a literal.
 *
 * The resolver gets the extractor's `linkpath`, which is the written target with the percent-encoding of a
 * markdown link decoded, as Obsidian does. Resolution happens once per **distinct** linkpath, in
 * first-appearance order.
 *
 * ## `direction` exists because a link graph has a direction, not two kinds of link
 *
 * docs/internal/api-contract.md: "`in` and `both` cover backlinks; there is no separate `/backlinks`
 * resource, because a link graph has a direction rather than two kinds of links, and one call is
 * one round trip instead of two."
 *
 * The default is `out`, and `out` **does not pay for the inbound scan at all**: `linkSnapshot` is
 * never called. That is assertable rather than aspirational, and it is asserted.
 *
 * `out` also skips the resolver work, because it has no link to resolve.
 *
 * ## Three states for `inbound`, and none of them is zero
 *
 * | State | Meaning |
 * | --- | --- |
 * | key absent | `direction=out`, so inbound was not asked for, or this page holds none of it |
 * | `null` | Asked for, and the walk did not finish inside `max_inbound_rows`. A lower bound is not a count, so none is published, and `meta.omitted` names it with `relation: "inbound"` |
 * | an array | Asked for, and the walk finished. This page's part of the sources that genuinely link here |
 *
 * An empty array and `null` are different answers and are never collapsed: `[]` means "nothing
 * points here", `null` means "not counted".
 *
 * ## Budget
 *
 * The three lists are one sequence, `outbound`, `unresolved`, then `inbound`, and a page is a stretch of it. A
 * list that this page holds nothing of is **absent**; an empty one means the note has none. Every page says in
 * `meta.next_cursor` whether more follows.
 *
 * The inbound walk is charged one **item** per source row it visits and zero bytes, checked
 * *before* each visit, so it stops before the row that will not fit rather than after. That rule
 * lives in `walkInboundRows` in `note-read.ts` and is shared with `/v1/note`: one rule for when a
 * backlink count is reportable, not two.
 *
 * ## Declared scopes — REPORTED as an inference
 *
 * `vault:read` and `links:read`. The graph is the entire point of this route, so it declares
 * `links:read` even for `direction=out`, where the answer comes from the note's own bytes: the
 * *question* asked is about the graph, and a credential without `links:read` has no business
 * enumerating who links to what.
 *
 * ## Declared error responses
 *
 * 400 `INVALID_PATH` or `INVALID_ARGUMENT` (a missing `path`, a budget that is not a number, or a
 * `direction` outside the closed set, refused with the accepted set in `recovery.parameters`),
 * 404 `NOTE_NOT_FOUND`, 413 `RESULT_LIMIT_EXCEEDED`, 503 `TRANSPORT_DISABLED`,
 * 500 `INTERNAL_ERROR`.
 *
 * ## No `obsidian` import
 *
 * Nothing here names an Obsidian type, which is the rule that lets the whole HTTP adapter be
 * bundled and tested with no editor running.
 */

import { createRoute, z } from '@hono/zod-openapi';

import { budgetReport, createBudget, requireAcceptableByteBudget, type OmittedItem } from '../../../core/budget.js';
import { scopeExtension } from '../../../core/auth/scopes.js';
import { checkAll } from '../../../core/checks.js';
import { successContent } from '../../../core/envelope.js';
import { ApiError } from '../../../errors.js';
import { readOutboundLinks, readPropertyLinks } from '../../../core/vault/markdown.js';
import type { VaultPorts } from '../../../core/vault/ports.js';
import { requireVault, type ResolvedAppServices } from '../app.js';
import { isWithinPrefix } from '../../../core/vault/paths.js';
import { pageOf } from '../../../core/search/scan.js';
import { pageFields } from '../search-schema.js';
import { contentEnvelope, errorRefusal, jsonBody, readonlyArray, SESSION_REFUSALS } from '../schema.js';
import { admitVaultRead } from './search-runtime.js';
import { guardFor, routeRequirement, type RouteMount } from './mount.js';
import {
	maxInboundRowsQueryField,
	partOmitted,
	pathQueryField,
	resolveNotePath,
	snapshotOf,
	walkInboundRows,
	type InboundLinkRow,
	type NoteSnapshot,
} from './note-read.js';

/* ------------------------------------------------------------------------- *
 * `direction`
 * ------------------------------------------------------------------------- */

/**
 * The closed set, in the order the endpoint line in docs/internal/api-contract.md writes it.
 *
 * Exported so the schema, the refusal message, and the response type cannot disagree about the
 * vocabulary — the same arrangement `FRONT_MATTER_WARNINGS` in `note-read.ts` uses, and the same
 * reason: a union and the array `z.enum` needs are different things, and the compiler should be
 * the one keeping them together.
 */
export const LINK_DIRECTIONS = ['out', 'in', 'both'] as const;

export type LinkDirection = (typeof LINK_DIRECTIONS)[number];

/** What a caller gets without saying anything. docs/internal/api-contract.md: "defaulting to `out`". */
export const DEFAULT_LINK_DIRECTION: LinkDirection = 'out';

/** The accepted set as prose, for a schema description and a refusal message. */
export const ACCEPTED_DIRECTIONS = LINK_DIRECTIONS.join(', ');

const DIRECTION_SET: ReadonlySet<string> = new Set<string>(LINK_DIRECTIONS);

/** Whether a caller-supplied value is one this route serves. */
function isLinkDirection(value: string): value is LinkDirection {
	return DIRECTION_SET.has(value);
}

/**
 * `direction`, as a schema field.
 *
 * `z.string()` rather than `z.enum`, and that is a deliberate divergence from a closed parameter
 * refused by the validator, copied from `include` on `GET /v1/note` for the reason given there:
 * `invalidArgumentFromValidation` in `errors.ts` publishes **only the field paths**, so the refusal
 * an agent would receive is "check: direction" — which says the parameter is wrong and nothing
 * about what would be right. `requireLinkDirection` refuses the same value by hand and carries the
 * accepted set across the boundary in `recovery.parameters`, which is the channel the contract
 * provides for exactly this.
 *
 * **The rejected value is not echoed.** It is caller-supplied and unbounded, and docs/internal/security.md
 * forbids replaying one back into whichever transcript or log the response lands in — while
 * telling the agent nothing it does not already know, since it sent the value.
 */
const directionQueryField = z
	.string()
	.optional()
	.openapi({
		description:
			`Which way the graph is walked. Accepted values: ${ACCEPTED_DIRECTIONS}. ` +
			'`out` (the default) returns what this note points at, `in` returns what points at it, ' +
			'`both` returns both. `out` never scans the link index, so it costs no items and is the ' +
			'cheap direction over a large vault.',
		example: 'both',
	});

/**
 * Resolve `direction`, refusing anything outside the closed set.
 *
 * @throws ApiError `INVALID_ARGUMENT` naming the accepted set in `recovery.parameters`.
 */
export function requireLinkDirection(requested: string | undefined): LinkDirection {
	if (requested === undefined) {
		return DEFAULT_LINK_DIRECTION;
	}
	if (isLinkDirection(requested)) {
		return requested;
	}
	throw new ApiError('INVALID_ARGUMENT', `direction accepts ${ACCEPTED_DIRECTIONS}, and nothing else.`, {
		retryable: false,
		recovery: {
			action: 'correct_request_parameters',
			parameters: { parameter: 'direction', accepted: [...LINK_DIRECTIONS] },
		},
		details: { parameter: 'direction', accepted: [...LINK_DIRECTIONS] },
	});
}

/* ------------------------------------------------------------------------- *
 * Schema
 * ------------------------------------------------------------------------- */

/**
 * One target this note links to, with the occurrence count.
 *
 * ## `target` is the path it resolved to, not the text that was written — REPORTED as a reading
 *
 * docs/internal/api-contract.md's example publishes `"target": "Projects/Research.md"` beside
 * `"resolved": true`, and its `unresolved` entries are keyed `linktext` rather than `target`. Both
 * details point the same way: a resolved entry names a **file in the vault**, and the field name for
 * the raw spelling is reserved for the entries that have no path — which is the only place the
 * written form carries any diagnostic value.
 *
 * The alternative reading, `target` as the source spelling, was rejected because it makes the route
 * unable to answer the question it exists for: `[[Beta]]` in `Notes/` and at the root can resolve to
 * two different notes, and under that reading both responses would be byte-identical
 * (`{"target": "Beta", "resolved": true}`) while meaning different files. An agent that cannot tell
 * two graphs apart has been told nothing.
 *
 * The source spelling is not lost: it is what `unresolved[].linktext` reports, and it is what the
 * extractor in `src/core/vault/markdown.ts` preserves.
 *
 * `resolved` is `true` for every entry in this build, because an unresolved target is in
 * `unresolved` instead. Kept because the document publishes it; reported rather than narrowed,
 * since a contract that says one thing and another thing is the failure priority 1 exists to
 * prevent.
 */
const outboundLinkSchema = z
	.object({
		target: z.string().openapi({
			description:
				'Vault-relative path of the note this target resolved to, resolved relative to this ' +
				'note. Two notes that both write `[[Beta]]` can therefore report different targets, ' +
				'because Obsidian resolves a link against the file it appears in. A target that ' +
				'resolved to nothing has no path and is reported in `unresolved` instead.',
		}),
		link_count: z.number().int().nonnegative().openapi({
			description:
				'How many times this note links this target, counting every occurrence in the bytes ' +
				'this request read. Occurrences written differently but resolving to the same note ' +
				'are counted together, because they are one target.',
		}),
		resolved: z.boolean().openapi({
			description:
				'Whether this target resolved. Every entry in this list is true by construction, since ' +
				'an unresolved target appears in `unresolved` where it can carry the source path.',
		}),
	})
	.openapi('OutboundLink');

/** One note that links here, and how many times. */
const inboundLinkSchema = z
	.object({
		source: z.string().openapi({
			description:
				'Vault-relative path of the note that links here, as the vault addresses it. The ' +
				'link index is keyed by source, so counting backlinks means visiting every row of it.',
		}),
		link_count: z.number().int().nonnegative().openapi({
			description: 'How many times that source links to this note, per the link index.',
		}),
	})
	.openapi('InboundLink');

/**
 * One target this note writes that resolves to nothing.
 *
 * A first-class result, not an error: docs/internal/api-contract.md, "Broken references are frequently
 * exactly what an agent is looking for, and they are trivially cheap to expose."
 */
const unresolvedLinkSchema = z
	.object({
		linktext: z.string().openapi({
			description: 'The destination as written, which resolved to no note in the vault.',
		}),
		from: z.string().openapi({
			description: 'The note the reference is written in. Always this response\'s `path`.',
		}),
	})
	.openapi('UnresolvedLink');

/**
 * The body.
 *
 * `outbound: []` means "this note links to nothing". An absent `outbound` means "none on this page".
 *
 * `inbound` has three states — absent (not asked for, or none on this page), `null` (walk cut short), and an
 * array — and none of them is a lower bound published as a count.
 */
const noteLinksSchema = z
	.object({
		path: z.string().openapi({ description: 'The validated, normalised path that was read.' }),
		direction: z.enum(LINK_DIRECTIONS).openapi({
			description:
				'The direction this response answers, after defaulting. Absent from `data` would be ' +
				'ambiguous with "no direction asked for", so it is echoed rather than inferred.',
		}),
		outbound: readonlyArray(outboundLinkSchema).optional().openapi({
			description:
				'What this note links to, in its text and its properties, parsed from the bytes this request read and resolved ' +
				'relative to this note, so each entry names a file in the vault. Empty when it links to ' +
				'nothing. Absent for direction=in, and when this page holds none of them.',
		}),
		inbound: readonlyArray(inboundLinkSchema).nullable().optional().openapi({
			description:
				'What links here, from the whole-vault link index, which is the only place backlinks ' +
				'exist. Absent for direction=out, and when this page holds none of them. Null means the walk ' +
				'did not finish inside max_inbound_rows, which is why meta.omitted then names this path with ' +
				'relation "inbound" — null is not zero and not a lower bound.',
		}),
		unresolved: readonlyArray(unresolvedLinkSchema).optional().openapi({
			description:
				'One entry per distinct target this note writes, in its text or its properties, that resolves to no note, in ' +
				'first-appearance order. Absent for direction=in, with path_prefix, and when this page holds none of them.',
		}),
	})
	.openapi('NoteLinks');

/** The parameters: a path, a direction, and both budgets. */
const noteLinksQuerySchema = z
	.strictObject({
		path: pathQueryField,
		direction: directionQueryField,
		path_prefix: z.string().optional().openapi({
			description: 'Only links to or from notes in this folder, subfolders included.',
			example: 'Projects/',
		}),
		...pageFields,
		// Spent on index rows the response never serialises. Absent from `noteQuerySchema`,
		// which serves the two note operations that have no inbound walk.
		max_inbound_rows: maxInboundRowsQueryField,
	})
	.openapi('NoteLinksQuery');

/**
 * The route.
 */
export const route = createRoute({
	method: 'get',
	path: '/v1/note/links',
	operationId: 'read_note_links',
	tags: ['notes'],
	summary: 'Report what one note links to, what links to it, and what it points at that does not exist.',
	description:
		'`outbound` and `unresolved` are parsed from the bytes this request read and resolved ' +
		'relative to this note, so they describe the note as stored rather than whatever the ' +
		'eventually-consistent cache currently believes, and each resolved entry names the file in ' +
		'the vault it resolves to. `inbound` cannot be: Obsidian indexes links only forwards, so ' +
		'counting backlinks means walking every source row of the index, and that walk is charged ' +
		'one item per row against max_inbound_rows. The links come in pages: outbound, then ' +
		'unresolved, then inbound, with the rest behind meta.next_cursor. An inbound walk that ' +
		'did not finish returns null rather than a lower bound. direction=out is the cheap ' +
		'direction: it reads the note, resolves nothing, and never touches the link index.',
	...scopeExtension('vault:read', 'links:read'),
	request: { query: noteLinksQuerySchema },
	responses: {
		200: {
			description: 'The note\u2019s links, with its truncation metadata.',
			...jsonBody(contentEnvelope(noteLinksSchema, 'NoteLinksResponse')),
		},
		400: errorRefusal(
			400,
			['INVALID_PATH', 'INVALID_ARGUMENT'],
			'A path that failed the path policy, a missing one, or a query value this API does not accept. ' +
				`\`direction\` accepts ${ACCEPTED_DIRECTIONS}.`,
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
 * The outbound half
 * ------------------------------------------------------------------------- */

/** One row of `outbound`, as the schema describes it. */
type OutboundLinkValue = {
	readonly target: string;
	readonly link_count: number;
	readonly resolved: boolean;
};

/** One row of `unresolved`, as the schema describes it. */
type UnresolvedLinkValue = {
	readonly linktext: string;
	readonly from: string;
};

/**
 * The two content-derived halves of the response, from one read. Properties come first, as in the note.
 *
 * ## Aggregation happens twice, on purpose
 *
 * Each **linkpath** is resolved once, so a note that links `[[Beta]]` three times costs one resolver
 * call rather than three. Resolution then maps those onto **paths**, and the counts are grouped on
 * the path — so two spellings that resolve to the same note, or two spellings from different folders that happen to land on the same file, are one row with one
 * count. A link graph counts edges to notes; it does not count strings.
 *
 * Resolution is sequential and in first-appearance order, and both lists keep that order. The
 * response is then deterministic, and a note with three hundred links cannot turn into three
 * hundred parallel calls against a vault the user is typing in — which is the same instinct
 * docs/internal/concurrency.md's read controls express.
 */
interface OutboundGraph {
	readonly outbound: readonly OutboundLinkValue[];
	readonly unresolved: readonly UnresolvedLinkValue[];
}

async function outboundFor(ports: VaultPorts, { path, content, parsed }: NoteSnapshot): Promise<OutboundGraph> {
	const resolved = new Map<string, string | null>();
	const counts = new Map<string, number>();
	const broken = new Set<string>();

	for (const { target, linkpath } of [...readPropertyLinks(parsed), ...readOutboundLinks(content)]) {
		let found = resolved.get(linkpath);
		if (found === undefined) {
			// `path` is the source path, and it is required rather than defaulted: Obsidian
			// resolves a link relative to the file it appears in.
			found = (await ports.structure.resolveLink(linkpath, path))?.path ?? null;
			resolved.set(linkpath, found);
		}
		if (found === null) {
			broken.add(target);
		} else {
			counts.set(found, (counts.get(found) ?? 0) + 1);
		}
	}

	const outbound: OutboundLinkValue[] = [];
	for (const [target, count] of counts) {
		outbound.push({ target, link_count: count, resolved: true });
	}

	const unresolved = [...broken].map((linktext) => ({ linktext, from: path }));
	return { outbound: Object.freeze(outbound), unresolved: Object.freeze(unresolved) };
}

/* ------------------------------------------------------------------------- *
 * Mounting
 *  */

/**
 * Register the route.
 *
 * Core, so registered unconditionally: a capability that vanished when something was off could not
 * tell an agent it was off.
 */
export function registerNoteLinks(mount: RouteMount, services: ResolvedAppServices): void {
	mount.app.openapi(
		{
			...route,
			middleware: guardFor(
				mount.chain,
				routeRequirement('vault:read', 'links:read'),
				mount.journal,
				mount.environment,
				'read_note_links',
			),
		},
		async (c) => {
			const caller = c.get('caller');

			// Admission before any vault access, so a refused request costs one in-flight
			// slot rather than a link-graph copy. See `docs/internal/audit-hono-http.md` HTTP-002.
			const admission = await admitVaultRead(services, caller.identity.credentialId, caller.deadlineAtMs);
			try {
				const query = c.req.valid('query');

				const { direction, path } = checkAll({
					max_response_bytes: () => requireAcceptableByteBudget(query.max_response_bytes),
					direction: () => requireLinkDirection(query.direction),
					path: () => resolveNotePath(query.path, services.pathNormaliser),
				});

				const vault = requireVault(services);
				// One read, for every direction. The 404 has to be the same answer whichever way
				// the graph is turned, and `snapshotOf` is the one place that decides it; a second
				// existence check here would be a second rule for the same refusal.
				const snapshot = await snapshotOf(vault, path);

				// The walk is work and the response is a page, so each has its own budget. One budget for both
				// meant that asking for a smaller page silently abandoned the walk.
				const walk = createBudget(query.max_response_bytes, query.max_inbound_rows);
				const omissions: OmittedItem[] = [];
				const { path_prefix } = query;
				const inFolder = (other: string): boolean =>
					path_prefix === undefined || isWithinPrefix(other, path_prefix, services.pathNormaliser);

				let outbound: readonly OutboundLinkValue[] | undefined;
				let unresolved: readonly UnresolvedLinkValue[] | undefined;
				let inbound: readonly InboundLinkRow[] | null | undefined;

				if (direction !== 'in') {
					const graph = await outboundFor(vault, snapshot);
					outbound = graph.outbound.filter(({ target }) => inFolder(target));
					// A target that resolves to nothing is in no folder.
					unresolved = path_prefix === undefined ? graph.unresolved : undefined;
				}

				if (direction !== 'out') {
					// The only call that touches the vault-wide index.
					const walked = walkInboundRows(await vault.structure.linkSnapshot(), snapshot.path, walk);
					inbound = walked.rows?.filter(({ source }) => inFolder(source)) ?? null;
					if (inbound === null) {
						omissions.push(partOmitted(path, 'inbound', 'max_items'));
					}
				}

				const page = pageOf<OutboundLinkValue | UnresolvedLinkValue | InboundLinkRow>(
					[...(outbound ?? []), ...(unresolved ?? []), ...(inbound ?? [])],
					{
						max_response_bytes: query.max_response_bytes,
						max_results: query.max_results,
						...(query.cursor === undefined ? {} : { cursor: query.cursor }),
						vault_revision: services.runtime.vaultRevision(),
						scope: `read_note_links ${JSON.stringify([snapshot.path, direction, path_prefix ?? ''])}`,
					},
					(link) => ('target' in link ? link.target : 'source' in link ? link.source : link.linktext),
				);
				const held = new Set<object>(page.items);
				/** This page's part of one list, or undefined when the list has entries and none are here. */
				const onPage = <T extends object>(links: readonly T[] | undefined): readonly T[] | undefined => {
					const here = links?.filter((link) => held.has(link));
					return here?.length === 0 && links?.length !== 0 ? undefined : here;
				};
				const parts = {
					outbound: onPage(outbound),
					inbound: inbound === null ? null : onPage(inbound),
					unresolved: onPage(unresolved),
				};

				services.sessions?.recordRead(caller.identity.credentialId, path);
				return c.json(
					successContent(
						{
							path: snapshot.path,
							direction,
							...(parts.outbound === undefined ? {} : { outbound: parts.outbound }),
							...(parts.inbound === undefined ? {} : { inbound: parts.inbound }),
							...(parts.unresolved === undefined ? {} : { unresolved: parts.unresolved }),
						},
						{ requestId: caller.requestId, warnings: [...linkWarnings(inbound === null), ...page.warnings] },
						{
							report: budgetReport(page.budget),
							omitted: [...omissions, ...page.omitted],
							...(page.next_cursor === undefined ? {} : { next_cursor: page.next_cursor }),
						},
					),
					200,
				);
			} finally {
				admission.release();
			}
		},
	);
}

/**
 * `meta.warnings` for the one fact a caller must know and cannot derive from the payload.
 *
 * `inbound: null` is machine-visible, so this is the human-legible channel beside it rather than
 * the only place it appears — the same arrangement `advisoryWarnings` in `note-read.ts` uses for a
 * cache-backed count.
 *
 * Nothing warns about `unresolved`: broken references are a result here, not a surprise, and a
 * warning for every one of them would be noise an agent has to learn to ignore.
 */
function linkWarnings(inboundIncomplete: boolean): readonly string[] {
	if (!inboundIncomplete) {
		return Object.freeze([]);
	}
	return Object.freeze([
		'Inbound links are null rather than a list: Obsidian indexes links in one direction, so ' +
			'counting backlinks means walking every source row in the index, and the walk did not ' +
			'finish within max_inbound_rows. Raise max_inbound_rows, or ask for direction=out if you only need ' +
			'what this note points at.',
	]);
}
