/**
 * The budget decision on the wire: what a caller may ask for, and what a response
 * reports about it.
 *
 * ## Why one module, and why here
 *
 * Priority 2 of `AGENTS.md` is that every response declares whether it was
 * truncated and names what it omitted. That single decision had **four owners**
 * before this module existed:
 *
 * | Concern | Owner before |
 * | --- | --- |
 * | Accounting, `OmittedItem`, `OMISSION_REASONS` | `core/budget.ts` |
 * | The published ceiling | `core/limits.ts` |
 * | The response-side schema | `adapters/http/schema.ts` |
 * | The request-side fields | `adapters/http/routes/search-read.ts`, since deleted |
 *
 * The last one was the defect. **Priority 2 was owned, on its request side, by a
 * search route**, which is why `context.ts` had to import `max_response_bytes` and
 * `max_results` from a module named after an unrelated endpoint. One declaration
 * here fixes that: the request and response sides of one decision, together.
 *
 * It sits at the adapter level rather than in `core/` for one reason: `core/`
 * carries no `zod`, and must not acquire it. The accounting is transport-free;
 * this is the HTTP projection of it. The MCP adapter will not need this module at
 * all — it inherits the accounting from `src/core/budget.ts` and maps its own tool
 * arguments. That is the payoff of the split, not an accident of it.
 *
 * ## No `obsidian` import
 *
 * Nothing here names an Obsidian type, which is what lets the adapter bundle and
 * test with no editor running.
 */

import { z } from '@hono/zod-openapi';

import { OMISSION_REASONS } from '../../core/budget.js';
import {
	MAX_BYTES_PER_RESPONSE,
	REQUEST_DEADLINE_MS_CEILING,
	REQUEST_DEADLINE_MS_DEFAULT,
} from '../../core/limits.js';

/* ------------------------------------------------------------------------- *
 * Request side — what a caller may ask for
 * ------------------------------------------------------------------------- */

/**
 * `max_response_bytes`, on a body rather than a query string.
 *
 * `z.number()` and not `z.coerce.number()`: a JSON body already carries real numbers, and coercion
 * exists only because `URLSearchParams` hands Hono strings. `"50000"` in a JSON body is a *string
 * the caller sent*, which is a different mistake from a quoted number in a query, and it gets the
 * refusal that says so.
 */
/**
 * `request_deadline_ms`, the one request knob that is a header rather than a field.
 *
 * `docs/internal/audit-hono-http.md` HTTP-003: `/v1/capabilities` advertised this
 * `default`/`ceiling` pair and no caller could move it, because every route that could take
 * a deadline is a `POST` whose body is read *after* the check chain. A header is available
 * when the chain runs and costs nothing to read.
 *
 * Declared here so the generated document names the same header `deadlineFromHeader` reads —
 * one spelling, not two that can drift.
 */
export const requestDeadlineMsHeader = z
	.coerce
	.number()
	.int()
	.min(1)
	.optional()
	.openapi({
		description:
			`Milliseconds this request may spend before it stops and reports a partial answer. ` +
			`Default ${REQUEST_DEADLINE_MS_DEFAULT}, ceiling ${REQUEST_DEADLINE_MS_CEILING}; ` +
			'anything above the ceiling is clamped to it. Only the routes that scan the vault ' +
			'honour it.',
		example: 5000,
	});

export const maxBytesField = z
	.number()
	.int()
	.min(1)
	.optional()
	.default(MAX_BYTES_PER_RESPONSE)
	.openapi({
		description:
			`Ceiling on the payload bytes this response may carry — \`data\`, not the envelope. ` +
			`The reported \`returned_bytes\` is the whole response and can exceed this by roughly ` +
			`one envelope. Default and maximum ${MAX_BYTES_PER_RESPONSE}.`,
	});

/**
 * `max_response_bytes`, as a **query parameter** rather than a body field.
 *
 * The same published parameter as `maxBytesField`, with the same default and the
 * same ceiling. The **only** difference is `z.coerce.number()`, and that is
 * forced: `c.req.valid('query')` hands Hono the raw `URLSearchParams` values, so
 * `max_response_bytes=50000` arrives as the string `"50000"` and a bare `z.number()` would
 * refuse every caller who quoted a number correctly.
 *
 * That asymmetry is deliberate in both directions. `maxBytesField` uses
 * `z.coerce.number()` nowhere, because a JSON body already carries real numbers —
 * and `"50000"` in a body is *a string the caller sent*, a different mistake from
 * a quoted number in a query, deserving the refusal that says so. Two forms of one
 * parameter, declared together so the difference between them is stated once
 * rather than being a surprise at each use site.
 *
 * **The ceiling is not enforced here.** A `.max()` on either form would answer
 * 400, and 400 tells an agent to change a request that was not wrong; the real
 * answer is "that is larger than this API publishes", which `errors.ts` maps to
 * 413. `requireAcceptableByteBudget` in `src/core/budget.ts` raises it instead.
 */
export const maxBytesQueryField = z.coerce
	.number()
	.int()
	.min(1)
	.optional()
	.default(MAX_BYTES_PER_RESPONSE)
	.openapi({
		description:
			`Ceiling on the payload bytes this response may carry — \`data\`, not the envelope. ` +
			`The reported \`returned_bytes\` is the whole response and can exceed this by roughly ` +
			`one envelope. Default and maximum ${MAX_BYTES_PER_RESPONSE}.`,
	});

/**
 * `max_results`, and what it bounds.
 *
 * **REPORTED as a deliberate non-invention.** No document publishes a ceiling for `max_results`, so
 * this has none — the same conclusion `GET /v1/note` reaches for the same reason. Inventing a
 * published limit no document states would be worse than letting the byte ceiling do the bounding,
 * which it does regardless of what `max_results` says.
 */
export const maxItemsField = z
	.number()
	.int()
	.min(1)
	.optional()
	.default(20)
	.openapi({ description: 'Most results one page may hold. The byte ceiling bounds the response regardless.' });

/* ------------------------------------------------------------------------- *
 * Response side — what a response reports about the budget it spent
 * ------------------------------------------------------------------------- */

/**
 * What one response asked for and what it returned, in both units.
 *
 * The same shape `budgetReport` in `src/core/budget.ts` produces. Declared here as
 * a schema rather than imported from a type because the contract is the document;
 * the two are held together by `c.json` refusing a body that does not match.
 *
 * ## `returned_bytes` is the response, not the payload
 *
 * `docs/internal/audit-repository.md` R-006. This used to be the sum of what the fitters charged, and
 * every fitter charges one value in isolation — so key names, braces, `warnings`, `omitted` and
 * the rest of `meta` were free. It under-reported on every response by 10-15%, silently, in the
 * direction that costs an agent tokens.
 *
 * It is now measured on the assembled response (`chargeEnvelope` in `src/core/envelope.ts`), so
 * `returned_bytes` is the size of what was sent. `requested_bytes` still bounds the **payload**
 * only, which is why the two can disagree, and why `returned_bytes` may exceed it by roughly one
 * envelope. `docs/internal/api-contract.md`'s knob table says so in the same words.
 */
export const budgetReportSchema = z
	.object({
		requested_bytes: z.number().int(),
		returned_bytes: z
			.number()
			.int()
			.openapi({
				description:
					'Serialised size of this response in bytes, envelope included. May exceed requested_bytes, which bounds the payload alone.',
			}),
		requested_items: z.number().int(),
		returned_items: z.number().int(),
	})
	.openapi('BudgetReport');

/**
 * One item the response deliberately did not return, and why.
 *
 * `reason` is the closed set from `src/core/budget.ts`. Declaring it from that
 * array rather than as a literal list here means a ninth reason cannot be added to
 * the contract without this schema changing with it.
 */
export const omittedItemSchema = z
	.object({
		path: z.string().openapi({ description: 'Where the omitted item can be found again.' }),
		reason: z.enum(OMISSION_REASONS),
		relation: z.string().optional().openapi({ description: 'Why the item was a candidate at all.' }),
	})
	.openapi('OmittedItem');