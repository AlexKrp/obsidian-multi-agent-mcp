/**
 * The schema vocabulary every route shares.
 *
 * ## Why one file
 *
 * The envelope is one contract (docs/api-contract.md, "Response envelope"), so
 * the schemas that describe it are declared once. A route that re-declared
 * `ResponseMeta` would produce a second component with the same name and a
 * subtly different shape, and `task contract:check` check 3 would then report a
 * removed field the first time one of the two drifted — which is the gate working,
 * but only after the drift has shipped.
 *
 * ## These schemas are the contract, not documentation of it
 *
 * Every response body is built by `success()`, `successContent()`, or `failure()`
 * in `src/core/envelope.ts`, and those functions return typed values. Passing the
 * result to `c.json` against the schema declared here is what makes the two
 * agree: a field added to `ContentMeta` and forgotten in `contentMetaSchema` is a
 * compile error, not a missing field discovered by an agent. That is the property
 * AGENTS.md's first priority asks for, and it is why the schema helpers below take
 * the payload schema as an argument rather than each route assembling an envelope
 * object literal of its own.
 *
 * ## Which envelope a route uses is a claim, not a preference
 *
 * `successEnvelope` and `contentEnvelope` exist separately because
 * `ContentEnvelope` cannot be built without `truncated`, `returned_bytes`,
 * `budget`, and `omitted`. A route whose result cannot be truncated by a budget —
 * capabilities, health — uses `successEnvelope`, and its response genuinely
 * carries no `truncated` field. Declaring `truncated: false` there would be a
 * field that can never vary, and a field that cannot vary teaches an agent to
 * read it without checking whether it was there. See `src/types.ts`,
 * `ContentMeta`.
 *
 * ## No `obsidian` import
 *
 * Nothing here names an Obsidian type, which is the rule that lets the whole HTTP
 * adapter be bundled and tested with no editor running.
 */

import { z } from '@hono/zod-openapi';

import { OMISSION_REASONS } from '../../core/budget.js';
import { ERROR_CODES, type ErrorCode } from '../../types.js';

/**
 * An array schema whose **type** is readonly.
 *
 * ## Why every response array goes through here
 *
 * `src/types.ts` declares `ResponseMeta.warnings`, `ContentMeta.omitted`, and every
 * other collection as `readonly T[]`, and `buildMeta` / `buildContentMeta` return them
 * that way. A plain `z.array(x)` infers a **mutable** `x[]`, and `readonly T[]` is not
 * assignable to `T[]` — so a route that built its body with the core envelope builders
 * and serialised it against a schema full of plain arrays would not compile.
 *
 * The two ways out are both bad on their own:
 *
 * - Re-declaring the envelope by hand with mutable arrays, which means the routes stop
 *   using `success()` and `successContent()` — and with them the type-level guarantee
 *   that a content response cannot omit its truncation metadata. Paying for a
 *   `readonly` mismatch with the repository's second priority is the wrong trade.
 * - Copying every array into a mutable one, which is the same drift with more steps.
 *
 * `.readonly()` makes the schema's inferred type `readonly T[]`, which is what the code
 * already produces, so the schema and the value finally agree and the response type is
 * still enforced in both directions.
 *
 * ## It changes the type and nothing else
 *
 * `@asteasolutions/zod-to-openapi` unwraps `ZodReadonly` and emits the inner array unchanged — no
 * `readOnly` keyword reaches `api/openapi.json`. That matters, because it is the whole reason to
 * accept the call: `.readonly()` is a **type-level** marker with **zero contract footprint**, so
 * aligning a schema with core's `readonly` collections changes nothing an agent can observe.
 * `tests/contract/capabilities.test.ts` asserts the keyword's absence from the generated
 * document, so a future upgrade that starts emitting it fails a test rather than quietly widening
 * the contract.
 *
 * ## Response schemas only
 *
 * Never use this for a request-side array. `max_items` is a number, and a future route
 * that takes a list would want it writable. That distinction is the whole reason this is
 * a named function rather than a convention.
 */
export function readonlyArray<T extends z.ZodType>(element: T) {
	return z.array(element).readonly();
}

/** The three fields every response carries. docs/api-contract.md, "Response envelope". */
export const responseMetaSchema = z
	.object({
		request_id: z.string().openapi({ description: 'Server-generated correlation id for this request.' }),
		api_version: z.string().openapi({ description: 'The API version this build speaks.' }),
		warnings: readonlyArray(z.string()).openapi({ description: 'Human-legible advisories. Empty, never absent.' }),
	})
	.openapi('ResponseMeta');

/**
 * What one response asked for and what it returned, in both units.
 *
 * The same shape `budgetReport` in `src/core/budget.ts` produces. Declared here as
 * a schema rather than imported from a type because the contract is the document;
 * the two are held together by `c.json` refusing a body that does not match.
 */
export const budgetReportSchema = z
	.object({
		requested_bytes: z.number().int(),
		returned_bytes: z.number().int(),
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

/**
 * The metadata a content-bearing response carries, which cannot exist without the
 * truncation fields.
 *
 * `next_cursor` is optional and never nullable — `src/types.ts` explains why, and
 * the schema has to agree or the document teaches a client to echo `null` back.
 */
export const contentMetaSchema = z
	.object({
		request_id: z.string(),
		api_version: z.string(),
		warnings: readonlyArray(z.string()),
		truncated: z.boolean().openapi({ description: 'Whether this is a partial answer.' }),
		returned_bytes: z.number().int(),
		budget: budgetReportSchema,
		omitted: readonlyArray(omittedItemSchema),
		next_cursor: z.string().optional(),
	})
	.openapi('ContentMeta');

/**
 * The machine-actionable next step a failure carries.
 *
 * `action` is a free string because the set of actions grows with the surface, and
 * an enum here would turn every new recovery hint into a breaking change to the
 * contract. A caller branches on the string it knows.
 */
export const recoveryHintSchema = z
	.object({
		action: z.string(),
		tool: z.string().optional(),
		parameters: z.record(z.string(), z.unknown()).optional(),
	})
	.openapi('RecoveryHint');

/**
 * The four fields of a failure, and nothing else.
 *
 * `code` is an enum over `ERROR_CODES`, which is what makes check 4 of
 * `task contract:check` load-bearing: a schema that named a code the code does not
 * declare fails the gate. `details` is absent because `ErrorBody` does not have it
 * — see the "What crosses the boundary" section of `errors.ts`.
 */
export const errorEnvelopeSchema = z
	.object({
		ok: z.literal(false),
		error: z.object({
			code: z.enum(ERROR_CODES),
			message: z.string(),
			retryable: z.boolean(),
			recovery: recoveryHintSchema.nullable(),
		}),
		meta: responseMetaSchema,
	})
	.openapi('ErrorEnvelope');

/** The envelope for a response that carries no budgetable content. */
export function successEnvelope<T extends z.ZodType>(data: T, name: string) {
	return z
		.object({
			ok: z.literal(true),
			data,
			meta: responseMetaSchema,
		})
		.openapi(name);
}

/**
 * The envelope for a response that carries content.
 *
 * Uses `contentMetaSchema`, so a body built by `successContent()` cannot be
 * serialised against a schema that forgot `truncated` or `omitted`.
 */
export function contentEnvelope<T extends z.ZodType>(data: T, name: string) {
	return z
		.object({
			ok: z.literal(true),
			data,
			meta: contentMetaSchema,
		})
		.openapi(name);
}

/**
 * A JSON response body carrying `schema`, in the shape `createRoute` wants.
 *
 * ## The key is a literal, and that is load-bearing
 *
 * `ReturnJsonOrTextOrResponse` in `@hono/zod-openapi` discriminates on
 * `keyof Content`: `keyof { 'application/json': … }` is the literal
 * `'application/json'`, and only a literal matches the template it tests. A
 * `Record<string, { schema }>` — which is what an indexed helper naturally returns —
 * has `keyof Content === string`, every arm of the conditional fails, the whole
 * typed-response union collapses to `never`, and the handler's return type stops
 * being checked at all. The response type would then be *un*enforced, silently,
 * which is the exact failure this repository's first priority exists to prevent.
 *
 * So the media type is written out here, literally, and the return type names it
 * literally. There is no `JSON_MEDIA_TYPE` constant to get wrong: the type does the
 * checking, and a second spelling of the same string is a second thing to change.
 */
export function jsonBody<T extends z.ZodType>(schema: T): {
	content: { 'application/json': { schema: T } };
} {
	return { content: { 'application/json': { schema } } };
}

/**
 * Every stable code, so a route file needs one import.
 */
export type { ErrorCode };

/** At least one code. An empty list is a compile error, not an empty response entry. */
export type ErrorCodes = readonly [ErrorCode, ...ErrorCode[]];

/**
 * One declared error response, carrying the codes that can arrive on it.
 *
 * ## Why the codes are a parameter and not the whole registry
 *
 * A route declares the refusals it can actually produce, and an agent reads a
 * declared 401 as "this can fail here". Listing all twenty codes on every route
 * would make the document's error columns meaningless and invite an agent to write
 * recovery paths for conditions that cannot occur. Each route passes its own list.
 *
 * ## Why one status takes a *list*
 *
 * `HTTP_STATUS_BY_CODE` is deliberately many-to-one in places: 503 carries
 * `TRANSPORT_DISABLED`, `FEATURE_DISABLED`, and `INTEGRATION_UNAVAILABLE`, and 409
 * carries four conflict codes whose remedies differ. An agent cannot tell those
 * apart by status, which is exactly why `error.code` exists — so the schema has to
 * enumerate every code that status can produce, or the document would understate
 * the failure surface of the route it describes.
 */
export function errorRefusal(
	status: number,
	codes: ErrorCodes,
	description: string,
): {
	description: string;
	content: { 'application/json': { schema: typeof errorEnvelopeSchema } };
} {
	return {
		description: `${description} One of: ${codes.join(', ')}.`,
		...jsonBody(errorEnvelopeSchema),
	};
}