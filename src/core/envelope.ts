/**
 * The shared response envelope.
 *
 * Both adapters serialise exactly these shapes, so an agent sees one contract
 * regardless of transport. Adapters may add transport-specific headers, never a
 * different body shape.
 *
 * Two envelopes exist, and which one a response gets is a claim about whether it
 * carries content:
 *
 * - `success()` builds the core envelope. Capabilities, health, a revision: nothing
 *   here can be truncated by a budget, so `meta` stays the three fields it has
 *   always been. `successContent()` builds the content envelope, whose `meta`
 *   cannot exist without `truncated` and `omitted`.
 *
 * The split is enforced by the type rather than by review, which is the whole point
 * of `ContentEnvelope`: an agent that cannot distinguish a complete result from a
 * partial one reports a half-answer as a whole one, so a content-bearing response
 * that forgot to say so would be silently wrong rather than visibly broken. See
 * AGENTS.md, "Two priorities", and docs/api-contract.md, "Pagination, limits, and
 * truncation".
 */

import type { BudgetReport, OmittedItem } from './budget.js';
import type {
	ContentEnvelope,
	ContentMeta,
	Envelope,
	ErrorEnvelope,
	ResponseMeta,
	SuccessEnvelope,
} from '../types.js';
import { API_VERSION } from '../types.js';
import { ApiError } from '../errors.js';

export interface RequestContext {
	readonly requestId: string;
	readonly warnings?: readonly string[];
}

/**
 * The facts a content-bearing response has to report, as the assembler knows them.
 *
 * `report` is required because "what did this cost" is not optional for content:
 * an agent that cannot see what it spent has to discover the ceiling by hitting it.
 * The other two are optional at the *input* because "there is no cursor" and "I
 * dropped nothing" are ordinary, frequent answers — but the output always carries
 * `truncated`, `next_cursor` when there is one, and `omitted` even when empty.
 */
export interface ContentMetaOptions {
	/** What this response spent, already computed from the assembler's `Budget`. */
	readonly report: BudgetReport;
	/**
	 * Candidates that were not returned, each with the reason.
	 *
	 * Omitting this is a claim that nothing was dropped, and the builder believes
	 * that claim — so a caller holding an omission list has to pass it. That is why
	 * `truncated` is derived from this list rather than asserted separately.
	 */
	readonly omitted?: readonly OmittedItem[];
	/**
	 * Cursor for the next page. Absent means this is the last page.
	 *
	 * Opaque to the caller; echo it back verbatim.
	 */
	readonly next_cursor?: string;
}

export function buildMeta(context: RequestContext): ResponseMeta {
	return {
		request_id: context.requestId,
		api_version: API_VERSION,
		warnings: context.warnings ?? [],
	};
}

/**
 * Build the meta for a content-bearing response.
 *
 * `returned_bytes` is read from `report` rather than passed separately, so the flat
 * field docs/api-contract.md shows and the `budget` object docs/context-retrieval.md
 * shows are two views of one number and cannot drift apart. Both are present
 * because they answer different questions: `returned_bytes` is the cheap answer to
 * "how much did this cost me", `budget` is the one that also says what was asked
 * for, which is what lets a caller throttle itself instead of rediscovering the
 * ceiling. It also duplicates a number to save the caller a dereference; that is a
 * deliberate ~30 bytes against a context window, and it is the whole reason both
 * documents' shapes are satisfied rather than one of them.
 *
 * ## `truncated` is derived, never passed in
 *
 * A caller-supplied `truncated` flag would allow `truncated: true` with an empty
 * `omitted[]` — "I dropped something but I will not say what", which is the one
 * answer the contract exists to make impossible. So the flag is computed from the
 * evidence: the response is truncated if and only if it named an omission or issued
 * a cursor. Both of the documented examples hold under that rule —
 * `truncated: true` with two omissions and a cursor in api-contract.md,
 * `truncated: false` with neither in search.md.
 *
 * The consequence worth knowing before adding an endpoint: a response that clipped
 * bytes out of a single item without dropping a whole item has no omission to name,
 * and must therefore still list the affected path with a reason. Clipping without
 * naming is not expressible here, on purpose.
 *
 * ## Docs disagree on where the cursor lives
 *
 * api-contract.md puts `next_cursor` in `meta`; search.md puts it in `data`. This
 * follows api-contract.md, which is the document that defines the envelope and the
 * one `task contract:check` reads. The two should be reconciled in docs/ before the
 * search route is written; recording it here is cheaper than discovering it in a
 * generated schema diff.
 *
 * This module imports nothing from `obsidian`, so it is testable without a runtime.
 */
export function buildContentMeta(context: RequestContext, options: ContentMetaOptions): ContentMeta {
	const cursor = options.next_cursor;
	if (cursor !== undefined && cursor.length === 0) {
		// A blank cursor is not a cursor: `decodeCursor('')` rejects it, so
		// publishing one would hand every client a token guaranteed to fail. It can
		// only come from a caller that meant "no cursor" and said it badly, which is
		// an internal invariant rather than a bad request — `INVALID_ARGUMENT` would
		// tell the agent to fix its own parameters, which is not the defect.
		throw new ApiError(
			'INTERNAL_ERROR',
			'A blank next_cursor was produced, which is not a position any caller could page from.',
			{ retryable: false },
		);
	}

	const omitted = options.omitted ?? [];
	const meta: ContentMeta = {
		...buildMeta(context),
		truncated: omitted.length > 0 || cursor !== undefined,
		returned_bytes: options.report.returned_bytes,
		budget: options.report,
		omitted,
	};

	// Absent rather than null: see `ContentMeta`. `exactOptionalPropertyTypes` means
	// the key cannot be present with an `undefined` value, so a client sees the
	// absence it must branch on rather than a field that serialises to nothing.
	return cursor === undefined ? meta : { ...meta, next_cursor: cursor };
}

/**
 * A success response carrying no content: nothing in `data` can be truncated by a
 * budget, so `meta` stays the three fields it has always been.
 *
 * Unchanged in signature, in shape, and in meaning. A caller that knows nothing
 * about budgets keeps compiling, which is what makes `ContentMeta` additive rather
 * than a contract change.
 */
export function success<T>(data: T, context: RequestContext): SuccessEnvelope<T> {
	return { ok: true, data, meta: buildMeta(context) };
}

/**
 * A success response carrying content, which therefore reports what it spent and
 * what it dropped.
 *
 * The only sanctioned way to produce a `ContentEnvelope`: the return type requires
 * the truncation fields, so a content envelope assembled by hand has to supply them
 * too, and there is no second path around this function.
 */
export function successContent<T>(
	data: T,
	context: RequestContext,
	options: ContentMetaOptions,
): ContentEnvelope<T> {
	return { ok: true, data, meta: buildContentMeta(context, options) };
}

/**
 * Serialise a core error. Only the code, message, retryability, and recovery
 * hint cross the boundary — never a stack trace, a host path, or a raw
 * third-party message.
 *
 * A failure carries `ResponseMeta`, not `ContentMeta`: it has no content, so there
 * is nothing to truncate and nothing honest to report about it.
 */
export function failure(error: ApiError, context: RequestContext): ErrorEnvelope {
	return {
		ok: false,
		error: {
			code: error.code,
			message: error.message,
			retryable: error.retryable,
			recovery: error.recovery,
		},
		meta: buildMeta(context),
	};
}

export type { ContentEnvelope, ContentMeta, Envelope };