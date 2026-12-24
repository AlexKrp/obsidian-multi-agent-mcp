/**
 * `GET /v1/audit` — the change journal, read as a cursor-paginated, filterable list.
 *
 * ## The endpoint that must never be empty
 *
 * docs/api-contract.md: "It is core and is populated from the first release — at minimum
 * with authentication failures and denied operations, so it is never an empty endpoint."
 * Phase 1 has no write surface, so there is no *successful* change to record; what is
 * recorded is every **refused** request, observed by the check chain.
 * `tests/contract/audit.test.ts` proves it the only honest way — by driving a real
 * rejection through the app and then reading this route.
 *
 * ## Ordering is core's decision, and this route follows it
 *
 * `ChangeJournal.query` returns **newest first** and pages *backwards*: `afterSequence` is
 * an exclusive lower bound and the next page is everything strictly older than the entry
 * the current page ended at. `src/core/journal.ts` argues why that is the only direction in
 * which the cursor is exclusive and gapless at once. Neither docs/concurrency.md nor
 * docs/api-contract.md states an order, so this route adopts core's rather than
 * re-deciding it; a second ordering in the adapter would be exactly the divergence
 * AGENTS.md's architecture invariants forbid.
 *
 * ## The cursor carries a sequence, and the field name inside it does not say so
 *
 * `encodeCursor({ offset, vaultRevision })` is the only cursor encoder in the repository
 * and its payload field is literally named `o` for "offset". This route puts a journal
 * **sequence** in it. That is safe because the cursor is opaque and `decodeCursor` promises
 * only a non-negative integer, but the name is a lie inside the token and a future reader
 * will be misled by it. `src/core/cursor.ts` is not this task's to change; the honest fix
 * there is a neutral payload field (`p`) plus a `bind: 'vault' | 'append-only'` marker, and
 * it is reported rather than worked around here.
 *
 * ## The cursor is bound to no vault revision, on purpose
 *
 * `decodeCursor(value, currentVaultRevision)` refuses a cursor minted against a different
 * vault revision, because a search result set is derived from the vault and a moved vault
 * means the position no longer refers to the same set. **The journal is not such a set.**
 * It is append-only: nothing is edited or removed, so a position in it never stops meaning
 * what it meant. Binding an audit cursor to the vault revision would invalidate every cursor
 * on the next write, and would make paging through history impossible exactly when there is
 * something to audit. `APPEND_ONLY_REVISION` is `0`, which no build reaches as a vault
 * revision.
 *
 * ## `successContent`, and why this is the route that needs it
 *
 * A page is budgetable: it can be cut short by `max_results` or by `max_response_bytes`, and the caller
 * has to be able to tell a complete page from a partial one. `successContent()` makes
 * `truncated`, `returned_bytes`, `budget`, and `omitted` mandatory at the type level, so this
 * response cannot be assembled without them. `GET /v1/capabilities` and `GET /v1/health` use
 * `success()` because nothing in either can be truncated — see `schema.ts`.
 *
 * ## What `omitted` names here
 *
 * Two distinct kinds of omission reach this route, and they are reported differently:
 *
 * 1. **A page stopped by a budget.** The entry the page stopped at is named, with
 *    `max_results` or `max_response_bytes`. Only that one entry is named; the rest is reachable through
 *    `next_cursor`. Enumerating ten thousand omissions would cost more context than the page
 *    it replaced, and a truncation that defeats its own budget is not a truncation.
 * 2. **Entries the journal's retention bound discarded.** `ChangeJournal` drops the oldest
 *    once it is full and reports it as `truncated` on the page — a *different* fact from the
 *    envelope's `truncated`, and one that must not be conflated with it. The response names
 *    it with `reason: "max_items"` (the bound is an item ceiling) and adds a `meta.warnings`
 *    line, so the reader learns both that the history is incomplete and how much is missing.
 *
 * ## Declared error responses
 *
 * - **400 `INVALID_ARGUMENT`** — a query value that failed the schema, or a cursor this API
 *   did not issue. `src/core/cursor.ts` explains at length why a bad cursor is an argument
 *   problem and not `REVISION_CONFLICT` or `PLAN_EXPIRED`.
 * - **413 `RESULT_LIMIT_EXCEEDED`** — `max_response_bytes` above the published ceiling. Not 400:
 *   `errors.ts` fixes this at 413 because exceeding a ceiling the contract publishes is a
 *   size problem, and the ceiling is published in `GET /v1/capabilities`.
 * - **503 `TRANSPORT_DISABLED`**, **500 `INTERNAL_ERROR`** — as everywhere.
 *
 * No 429: reading the journal costs no file reads and nothing in `src/core/ratelimit.ts`
 * meters it yet. Declaring `RATE_LIMITED` for a limit nothing enforces would invite an agent
 * to write a back-off path for a condition that cannot occur.
 */

import { createRoute, z } from '@hono/zod-openapi';

import {
	blockingReasons,
	budgetReport,
	createBudget,
	omitted,
	spend,
	type BudgetOmissionReason,
	type BudgetReport,
} from '../../../core/budget.js';
import { decodeCursor, encodeCursor } from '../../../core/cursor.js';
import { successContent } from '../../../core/envelope.js';
import { scopeExtension } from '../../../core/auth/scopes.js';
import { ApiError, ERROR_CODES } from '../../../errors.js';
import { MAX_BYTES_PER_RESPONSE } from '../../../core/limits.js';
import {
	ChangeJournal,
	JOURNAL_OPERATIONS,
	type JournalEntry,
	type JournalPage,
	type JournalQuery,
} from '../../../core/journal.js';
import { contentEnvelope, errorRefusal, jsonBody, readonlyArray, SESSION_REFUSALS } from '../schema.js';
import { guardFor, routeRequirement, type RouteMount } from './mount.js';

/* ------------------------------------------------------------------------- *
 * Schema
 * ------------------------------------------------------------------------- */

/**
 * One journal entry, on the wire.
 *
 * ## Why it is not `docs/credentials.md`'s example verbatim — REPORTED
 *
 * The worked example in that document spells the fields `seq`, `ts`, `actor_id`,
 * `credential_label`, `client_id`, `session_id`, `idempotency_key`, `request_id`,
 * `operation`, `path`, `previous_revision`, `new_revision`, `result`, `undo_ref`.
 * `src/core/journal.ts` — which is the code that owns the entry and is not this task's to
 * change — spells them `sequence`, `at`, `operation`, `actor{actor_id, tier, client_id,
 * session_id}`, `path`, `result`, `code`, `detail`.
 *
 * This route publishes **core's** names, because a route that reshaped core's entry on the
 * wire would produce a second vocabulary for one thing, and the MCP adapter would have no
 * way to know which is the contract. The document and the code therefore disagree, and the
 * orchestrator should correct `docs/credentials.md`'s example. Naming the divergence here
 * is the honest alternative to publishing a field set nothing in the codebase produces.
 *
 * `detail` is where the request-level facts live: `request_id`, `method`, `request_path`,
 * `operation_id`, and `transport`. Core declares it as a bounded free-form record, which is
 * exactly what an endpoint-specific locator needs, and it is why no field had to be added
 * to core for this route.
 *
 * `code` is an enum over `ERROR_CODES`, which is what makes check 4 of
 * `task contract:check` load-bearing here: a schema naming a code the registry does not
 * declare fails the gate.
 */
const journalEntrySchema = z
	.object({
		sequence: z.number().int().positive().openapi({ description: 'Monotonic. A gap is normal after a restart.' }),
		at: z.number().int().openapi({ description: 'Epoch milliseconds the entry was recorded.' }),
		operation: z.enum(JOURNAL_OPERATIONS).openapi({ example: 'request_rejected' }),
		actor: z
			.object({
				actor_id: z.string(),
				parent_id: z
					.string()
					.nullable()
					.openapi({ description: 'The role credential that opened the session. Null for any other actor.' }),
				tier: z.enum(['scoped', 'session', 'anonymous', 'user']).openapi({ description: '`user` is the person, in settings.' }),
				client_id: z.string().nullable().openapi({ description: 'Untrusted X-Client-Id hint.' }),
				session_id: z.string().nullable().openapi({ description: 'Untrusted X-Session-Id hint.' }),
			})
			.openapi('JournalActor'),
		path: z.string().nullable().openapi({ description: 'Vault path, or null for no particular file.' }),
		result: z.enum(['accepted', 'refused']),
		code: z.enum(ERROR_CODES).nullable(),
		detail: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
	})
	.openapi('JournalEntry');

/**
 * The filters and budgets, as the query string.
 *
 * ## Shape validation only — the ceiling is enforced by the handler
 *
 * `max_response_bytes` accepts any positive integer here, and the route raises
 * `RESULT_LIMIT_EXCEEDED` for one above the published ceiling. A `.max()` on the schema
 * would answer 400 instead, and 400 tells an agent to change its request when the real answer
 * is "that is larger than this API publishes" — a different condition with a different remedy,
 * which is why the code exists.
 *
 * `operation` is an enum over core's `JOURNAL_OPERATIONS`, so a filter that matches nothing is
 * a filter that matches nothing rather than a silent string comparison against a typo. The
 * closed list is core's decision and this route does not widen it.
 *
 * `.default()` rather than the route supplying one: a default in the schema is visible in
 * `api/openapi.json`, so an agent can read the default instead of discovering it by asking.
 *
 * ## `z.coerce.number()`, and why it is not a convenience
 *
 * A query string is text. `c.req.valid('query')` hands Hono the raw `URLSearchParams` values,
 * so `max_results=50` arrives as `"50"`, and a bare `z.number()` would reject every caller that
 * quoted a number correctly. Coercion happens here — at the boundary, in the schema — rather
 * than in the handler, so the schema the document publishes is the schema that validated the
 * request. `min(1)` still catches the empty string, which coerces to `0`.
 */
const auditQuerySchema = z
	.object({
		credential_id: z.string().min(1).optional().openapi({ description: 'Only entries from this actor.' }),
		path: z.string().min(1).optional().openapi({ description: 'Only entries naming this vault path.' }),
		operation: z.enum(JOURNAL_OPERATIONS).optional().openapi({ description: 'Only entries for this operation.' }),
		max_results: z
			.coerce
			.number()
			.int()
			.min(1)
			.optional()
			.default(50)
			.openapi({ description: 'Ceiling on entries returned. Default 50.' }),
		max_response_bytes: z
			.coerce
			.number()
			.int()
			.min(1)
			.optional()
			.default(MAX_BYTES_PER_RESPONSE)
			.openapi({ description: `Ceiling on returned bytes. Default and maximum ${MAX_BYTES_PER_RESPONSE}.` }),
		cursor: z.string().min(1).optional().openapi({ description: 'Echo meta.next_cursor verbatim.' }),
	})
	.openapi('AuditQuery');

const auditPageSchema = z
	.object({
		entries: readonlyArray(journalEntrySchema),
		/** Entries the journal still retains, so a caller can see the size of the history. */
		retained: z.number().int().nonnegative(),
	})
	.openapi('AuditPage');

/**
 * The revision both encode and decode are given.
 *
 * See the module header. Zero is not a vault revision any build reaches, so a cursor minted
 * here can never be mistaken for one a search route issued.
 */
const APPEND_ONLY_REVISION = 0;

/**
 * The one question `GET /v1/audit` pages through.
 *
 * The filters are a query parameter, so two audit pages can differ — but the *cursor*
 * carries a fingerprint of the result ordering, not of the filter. A journal is append-only
 * and ordered by sequence, so a position is meaningful for every filter set; binding the
 * cursor to the filter would force a caller paging two different filters to restart, for no
 * gain. One constant, and `R-005`'s protection still applies: an audit cursor cannot be
 * handed to a search route.
 */
const AUDIT_SCOPE = 'audit';

/* ------------------------------------------------------------------------- *
 * Projection
 * ------------------------------------------------------------------------- */

/** One entry as it crosses the boundary. */
type WireEntry = {
	readonly sequence: number;
	readonly at: number;
	readonly operation: (typeof JOURNAL_OPERATIONS)[number];
	readonly actor: {
		readonly actor_id: string;
		readonly parent_id: string | null;
		readonly tier: JournalEntry['actor']['tier'];
		readonly client_id: string | null;
		readonly session_id: string | null;
	};
	readonly path: string | null;
	readonly result: 'accepted' | 'refused';
	readonly code: (typeof ERROR_CODES)[number] | null;
	readonly detail: Readonly<Record<string, string | number | boolean | null>>;
};

/**
 * Core's entry, projected onto the wire names.
 *
 * ## Only the actor block is renamed, and that is deliberate
 *
 * docs/concurrency.md, docs/open-decisions.md, and docs/credentials.md all name the field
 * **`actor_id`** — it is the field `Revocation` and `undo` depend on — so the wire spells it
 * that way. `client_id` and `session_id` follow from the same sentence. Everything else keeps
 * core's name: `sequence` and `at` rather than the example's `seq` and `ts`, because those
 * names appear in exactly one worked example of a *Phase 4* entry and renaming two fields to
 * match an illustrative snippet would mean the adapter and core could not be compared by eye.
 * **The residual divergence is reported**: `docs/credentials.md`'s example should be corrected
 * to `sequence` and `at`, or core should adopt `seq` and `ts`; one of the two is wrong and
 * neither is this task's to change.
 *
 * ## A copy, not a reference
 *
 * `ChangeJournal.append` freezes every entry it stores, and this projection is the only place
 * the adapter reshapes one. Returning the stored object would put core's camelCase keys on the
 * wire as well as its snake_case ones — two spellings of one field in one response.
 */
function toWire(entry: JournalEntry): WireEntry {
	return {
		sequence: entry.sequence,
		at: entry.at,
		operation: entry.operation,
		actor: {
			actor_id: entry.actor.actorId,
			parent_id: entry.actor.parentId,
			tier: entry.actor.tier,
			client_id: entry.actor.clientId,
			session_id: entry.actor.sessionId,
		},
		path: entry.path,
		result: entry.result,
		code: entry.code,
		detail: entry.detail,
	};
}

/**
 * The locator reported for entries the journal's retention bound discarded.
 *
 * `OmittedItem.path` is required and its meaning is "where the omitted item can be found
 * again". A discarded entry is gone — there is no path to it — so the honest locator is a
 * named sentinel rather than an invented one. `max_results` is the reason because the bound
 * that dropped them is an item count, and it is one of the eight reasons
 * `OMISSION_REASONS` declares.
 */
const DISCARDED_LOCATOR = '(journal retention bound)';

/**
 * The route.
 *
 * ## Declared scopes — REPORTED as an inference
 *
 * No document names a scope for `GET /v1/audit`. `src/core/auth/scopes.ts` records that the
 * core routes need `vault:read`, `links:read`, and `metadata:read` because they are not
 * features and no toggle declares them; of those three, the journal is metadata *about* the
 * vault rather than its content, so `metadata:read` is the one that fits. `GET /v1/health`
 * makes the same inference. **If the intended answer is narrower than `metadata:read` for
 * either route, the fix is to change the `x-scopes` extension — check 5 of
 * `task contract:check` will accept any scope in the canonical list.**
 *
 * A credential holding this scope sees every entry, including other credentials'. That is
 * what an audit trail is for, and docs/credentials.md's "Credential-label disclosure"
 * already records credential labels as visible to peers as a deliberate disclosure.
 */
export const route = createRoute({
	method: 'get',
	path: '/v1/audit',
	operationId: 'query_audit',
	tags: ['audit'],
	summary: 'Read the change journal, cursor-paginated and filterable.',
	description:
		'Newest first, paging backwards through history. Filter by credential_id, path, or operation. ' +
		'Every page declares whether it is complete: a page stopped by a budget names the entry it ' +
		'stopped at and carries a cursor for the rest, and a history the journal has already ' +
		'discarded entries from is reported as incomplete rather than served silently.',
	...scopeExtension('metadata:read'),
	// Declared here and nowhere else: the query schema *is* the request contract, and
	// `c.req.valid('query')` only typechecks because the document and the handler read the same
	// object.
	request: { query: auditQuerySchema },
	responses: {
		200: {
			description: 'One page of journal entries, with its truncation metadata.',
			...jsonBody(contentEnvelope(auditPageSchema, 'AuditResponse')),
		},
		400: errorRefusal(400, ['INVALID_ARGUMENT'], 'A query value or a cursor this API did not issue.'),
		413: errorRefusal(413, ['RESULT_LIMIT_EXCEEDED'], 'A budget above the published ceiling.'),
		...SESSION_REFUSALS,
		503: errorRefusal(503, ['TRANSPORT_DISABLED'], 'The REST listener is switched off.'),
		500: errorRefusal(500, ['INTERNAL_ERROR'], 'A fault on this side.'),
	},
});

/* ------------------------------------------------------------------------- *
 * The page
 * ------------------------------------------------------------------------- */

/**
 * Core's journal filters without the limit.
 *
 * `JournalQuery.limit` is required by core, and it is not something a caller of this route
 * chooses directly: `assemblePage` asks for one more than it will return. Naming the type
 * without it makes that structural rather than a convention — a filter object cannot be built
 * here with a `limit` in it at all.
 */
type JournalFilters = Omit<JournalQuery, 'limit'>;

/** A page, plus everything the envelope has to say about it. */
interface AssembledPage {
	readonly page: JournalPage;
	/** Sequence of the entry the page stopped at, and for which ceilings. */
	readonly stoppedAtSequence: number | null;
	readonly stopReasons: readonly BudgetOmissionReason[];
	/** Sequence the next page starts strictly before, or `null` when this is the last. */
	readonly nextAfterSequence: number | null;
	/** What the page spent, so the arithmetic happens exactly once. */
	readonly report: BudgetReport;
}

/** UTF-8 bytes of one entry, for the byte budget. `length` alone would undercount non-ASCII. */
const utf8 = new TextEncoder();

function entryBytes(entry: JournalEntry): number {
	return utf8.encode(JSON.stringify(entry)).byteLength;
}

/**
 * The locator a stopped entry is reported under.
 *
 * `OmittedItem.path` means "where the omitted item can be found again", and a journal entry's
 * position key is its sequence — not a vault path, which is null for every refusal that never
 * reached the vault, and not `detail.request_path`, which core declares as free-form and could
 * therefore be absent on any entry. A sequence is dense, monotonic, and exactly what the next
 * cursor pages from, so naming it makes the omission actionable: an agent that wants the entry
 * can page to it.
 */
function locatorFor(sequence: number): string {
	return `sequence ${String(sequence)}`;
}

/**
 * Fit core's page into both ceilings.
 *
 * `query.limit` is set here and nowhere else: the caller supplies filters only, so there is one
 * place that knows the window is `maxItems + 1` and therefore one place to change if that
 * arithmetic ever differs.
 *
 * The loop is the whole of the contract, and it is written so that **no entry is ever
 * skipped**:
 *
 * - An entry is returned only if `blockingReasons` says it fits, so the byte ceiling is
 *   respected exactly rather than approximately. `blockingReasons` is core's own predicate,
 *   so "which ceiling stopped us" is decided in one place and the reason in `omitted` is one
 *   of the reasons `OMISSION_REASONS` declares.
 * - **The cursor is taken from core only when every entry core returned fitted.** Core computed
 *   its cursor against `limit` entries; a byte budget can stop the page earlier, and a cursor
 *   built from the wider page would skip everything in between. When the page stopped early the
 *   cursor is the sequence of the last entry *kept*, which is the only value that makes the next
 *   page start exactly where this one stopped.
 * - `truncated` is then derived: an early stop means omissions were named, and core's cursor
 *   means more exists. A page that consumed its whole window and reached the oldest entry has
 *   neither, and reports `truncated: false` — the truth, and the reason the envelope derives the
 *   flag rather than accepting it.
 */
function assemblePage(
	journal: ChangeJournal,
	filters: JournalFilters,
	maxItems: number,
	maxBytes: number,
): AssembledPage {
	const budget = createBudget(maxBytes, maxItems);
	// `+ 1` so "are there older entries" is a fact rather than an inference from a full page.
	const page = journal.query({ ...filters, limit: maxItems + 1 });

	const entries: JournalEntry[] = [];
	let spent = budget;
	let stopReasons: readonly BudgetOmissionReason[] = [];

	for (const entry of page.entries) {
		const cost = entryBytes(entry);
		const blocked = blockingReasons(spent, cost);
		if (blocked.length > 0) {
			stopReasons = blocked;
			break;
		}
		spent = spend(spent, cost);
		entries.push(entry);
	}

	const lastKept = entries[entries.length - 1];
	const stoppedAtEntry = stopReasons.length > 0 ? page.entries[entries.length] : undefined;
	const nextAfterSequence =
		lastKept === undefined ? null : stopReasons.length > 0 ? lastKept.sequence : page.nextAfterSequence;

	return {
		page: Object.freeze({ ...page, entries: Object.freeze(entries) }),
		stoppedAtSequence: stoppedAtEntry?.sequence ?? null,
		stopReasons,
		nextAfterSequence,
		report: budgetReport(spent),
	};
}

/* ------------------------------------------------------------------------- *
 * Mounting
 * ------------------------------------------------------------------------- */

/**
 * Refuse a budget above the published ceiling.
 *
 * `RESULT_LIMIT_EXCEEDED` rather than `INVALID_ARGUMENT`, per `errors.ts`: exceeding a ceiling
 * the contract publishes is a size problem, and the ceiling is published in
 * `GET /v1/capabilities`, which publishes it as `max_bytes_per_response`. The recovery hint names
 * the ceiling, so an agent can throttle itself without a second discovery call.
 *
 * ## Only `max_response_bytes` has one — REPORTED as a deliberate non-invention
 *
 * `docs/api-contract.md` groups `max_response_bytes` and `max_results` under this code, and
 * `errors.ts` names both. There is no published ceiling for `max_results` anywhere:
 * `src/core/limits.ts` publishes `max_files_per_request` (files *read*, which this route reads
 * none of) and `max_bytes_per_response`. Declaring a ceiling for `max_results` here would invent a
 * published limit no document states, which is worse than leaving the byte ceiling to do the
 * bounding — and it does bound it, because `blockingReasons` refuses an entry that does not fit
 * either way. The parameter is still taken as a name so the second ceiling is one line away once a
 * document states one.
 */
// `parameter` names the **request knob** the caller can change, so it carries the wire name
// rather than an internal identifier. `max_items`/`max_bytes` survive only as
// `meta.omitted[].reason` values, which a caller cannot send.
function requireWithinCeiling(
	parameter: 'max_results' | 'max_response_bytes',
	requested: number,
	ceiling: number,
): void {
	if (requested <= ceiling) {
		return;
	}
	throw new ApiError(
		'RESULT_LIMIT_EXCEEDED',
		`${parameter} is ${requested}, which is above the published ceiling of ${ceiling}.`,
		{
			retryable: false,
			recovery: {
				action: 'reduce_request_budget',
				parameters: { parameter, requested, ceiling },
			},
			details: { parameter, requested, ceiling },
		},
	);
}

/**
 * Register the route.
 *
 * Takes only the mount: unlike the other two it reads no resolved service, because the journal
 * is mounted state and the route has no dependency on the vault, the toggles, or the clock
 * beyond what the check chain already used. Saying so by taking a narrower argument is more
 * honest than taking `services` and ignoring it.
 */
export function registerAudit(mount: RouteMount): void {
	mount.app.openapi(
		{
			...route,
			middleware: guardFor(
				mount.chain,
				routeRequirement('metadata:read'),
				mount.journal,
				mount.environment,
				'query_audit',
			),
		},
		(c) => {
			const query = c.req.valid('query');
			requireWithinCeiling('max_response_bytes', query.max_response_bytes, MAX_BYTES_PER_RESPONSE);

			// Filters only — no `limit`, which `assemblePage` owns.
			const filters: JournalFilters = {
				...(query.credential_id === undefined ? {} : { credentialId: query.credential_id }),
				...(query.path === undefined ? {} : { path: query.path }),
				...(query.operation === undefined ? {} : { operation: query.operation }),
			};

			const afterSequence =
				query.cursor === undefined ? undefined : decodeCursor(query.cursor, APPEND_ONLY_REVISION, AUDIT_SCOPE).offset;
			// `exactOptionalPropertyTypes` on: a key present with `undefined` is not the same as
			// an absent key, and `JournalQuery.afterSequence?` is the latter.
			const cursorFilter = afterSequence === undefined ? {} : { afterSequence };

			const assembled = assemblePage(
				mount.journal,
				{ ...filters, ...cursorFilter },
				query.max_results,
				query.max_response_bytes,
			);
			const caller = c.get('caller');

			// A history the journal has already dropped entries from is incomplete whatever this
			// page contains, so it is reported through `omitted` — which is what makes the
			// envelope's `truncated` true — and repeated in `warnings`, which is the
			// human-legible channel for a fact the caller cannot act on but must know.
			const stoppedAt = assembled.stoppedAtSequence;
			const omissions = [
				...(stoppedAt === null
					? []
					: assembled.stopReasons.map((reason) => omitted(locatorFor(stoppedAt), reason))),
				// `retention`, not `max_items`: the caller did not run out of budget, the journal
			// dropped entries. The two have different causes and different remedies — one is
			// the caller's page size, the other is a bound this API publishes — and naming the
			// wrong one sends an agent to shorten a request that was never too long.
			...(assembled.page.truncated ? [omitted(DISCARDED_LOCATOR, 'retention')] : []),
			];

			return c.json(
				successContent(
					{ entries: assembled.page.entries.map(toWire), retained: assembled.page.retained },
					{
						requestId: caller.requestId,
						...(assembled.page.truncated
							? {
									warnings: [
										'This history is incomplete. Session starts, context reads, and refusals at or below sequence ' +
											`${String(assembled.page.discardedBefore)} are gone: they are kept in memory, up to a bound, ` +
											'and end with Obsidian. Changes to notes are kept for up to 90 days.',
									],
								}
							: {}),
					},
					{
						report: assembled.report,
						omitted: omissions,
						...(assembled.nextAfterSequence === null
							? {}
							: {
									next_cursor: encodeCursor({
									scope: AUDIT_SCOPE,
										offset: assembled.nextAfterSequence,
										vaultRevision: APPEND_ONLY_REVISION,
									}),
								}),
					},
				),
				200,
			);
		},
	);
}