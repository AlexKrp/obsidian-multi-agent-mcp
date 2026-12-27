/**
 * Byte and item accounting for every content-bearing response.
 *
 * The two priorities of this repository meet in this file. Priority 1 is a
 * durable contract; priority 2 is token safety, where every byte returned is
 * spent from an agent's context window. Item counts are a proxy, bytes are the
 * honest unit, so both are accepted, both are tracked, and a response reports
 * what each one cost. See AGENTS.md, "Two priorities", and docs/internal/api-contract.md,
 * "Pagination, limits, and truncation".
 *
 * `OMISSION_REASONS` is the most load-bearing declaration here. An agent that
 * cannot tell a complete result from a partial one will report a half-answer as a
 * whole one, so the set is closed at exactly nine values: nothing may invent a
 * ninth, nothing may drop one, and every omission carries one of them. The unit
 * test asserts both the contents and the length.
 *
 * A `Budget` is an immutable value rather than a mutable counter, and every
 * function here is pure. That is a deliberate choice, not an incidental one: a
 * reader assembling a response from several sources holds one budget and threads
 * it through, so a hidden accumulator would make the assembly order-dependent
 * and untestable. With values, "what did I spend" and "what is left" are pure
 * functions of the value, and a spend that does not fit is visible as an
 * unchanged budget rather than as a silently overshot ceiling.
 *
 * `spend` never exceeds its ceiling. It refuses the amount and returns the input
 * unchanged, because an accounting primitive that can overshoot its own limit is
 * worse than no accounting at all: the caller would believe it was bounded while
 * filling an agent's context window.
 *
 * This module imports nothing from `obsidian`, so it is testable without an
 * Obsidian runtime.
 */

import { ApiError } from '../errors.js';
import { MAX_BYTES_PER_RESPONSE } from './limits.js';

/**
 * Refuse a requested byte budget that this API will not serve.
 *
 * ## Why this is here and not in `limits.ts`
 *
 * The number lives in `limits.ts`, and that module documents itself as importing
 * nothing at all — which is exactly why it cannot hold the *refusal*. Raising
 * `ApiError` would give it a dependency, so the ceiling and the answer to it have
 * to live in different places. This is that place: the module that owns budget
 * accounting owns the refusal to budget more than the ceiling.
 *
 * ## Why there was one of these and not three
 *
 * There were **three**, in `src/core/search/scan.ts`,
 * `src/core/context/service.ts`, and `src/adapters/http/routes/note-read.ts`, and
 * `scan.ts` reported the duplication in its own header rather than hiding it.
 * Two of the three agreed. One did not, and the disagreement was not cosmetic:
 *
 * | | two of the three | the outlier |
 * | --- | --- | --- |
 * | `code` | `RESULT_LIMIT_EXCEEDED` | `RESULT_LIMIT_EXCEEDED` |
 * | `recovery.action` | `reduce_request_budget` | `correct_request_parameters` |
 * | `details` | `{ parameter, requested, ceiling }` | `{ parameter, max_response_bytes, limit }` |
 *
 * So the same request — `max_response_bytes` above the published ceiling — was refused with
 * two different remedies depending on which endpoint received it, and an agent told
 * to *correct its parameters* for a value that is perfectly well formed. That is
 * priority 2 of `AGENTS.md` failing one layer up: the recovery hint has to be as
 * consistent as the truncation metadata.
 *
 * The majority semantics win, and they are the better-reasoned ones.
 * `RESULT_LIMIT_EXCEEDED` rather than `INVALID_ARGUMENT` because exceeding a
 * ceiling the contract publishes is a **size** problem, not a malformed parameter;
 * `errors.ts` maps it to 413 rather than 400 for the same reason, and 400 tells an
 * agent to change a request that was not wrong. `reduce_request_budget` rather than
 * `correct_request_parameters` because there is nothing to correct — the parameter
 * is valid, it is simply larger than this API publishes.
 *
 * ## The non-finite guard
 *
 * The outlier also rejected a non-finite value first, as `INVALID_ARGUMENT`. That
 * branch is **defence in depth and unreachable through the published schemas** —
 * `z.number()` refuses a string and `z.coerce.number().int()` refuses `NaN` and
 * `Infinity` before a value reaches here. It is kept because it costs nothing and
 * because the callers that coerce from a query string are exactly where a
 * non-finite value would arrive if a schema were ever loosened. It is labelled
 * unreachable so nobody mistakes it for a live path.
 *
 * ## One function, both adapters
 *
 * Checked here rather than in a route because the same number must hold for MCP
 * too, and a ceiling one adapter remembers is a ceiling the other does not have.
 */
export function requireAcceptableByteBudget(requested: number): void {
	// Every string here names the **request knob**, so every one moved with the rename to
	// `max_response_bytes`. That is distinct from `OMISSION_REASONS` in this same file, which
	// publishes `'max_bytes'` as a *response* value in `meta.omitted[].reason` and did not move.
	// Leaving these behind would tell an agent to fix a parameter that no longer exists — and
	// the gate would not catch it, because `details` and `recovery.parameters` are free-form
	// records rather than enumerated fields.
	if (typeof requested !== 'number' || !Number.isFinite(requested)) {
		throw new ApiError('INVALID_ARGUMENT', 'max_response_bytes must be a number.', {
			retryable: false,
			recovery: {
				action: 'correct_request_parameters',
				parameters: { parameter: 'max_response_bytes' },
			},
			details: { max_response_bytes: String(requested) },
		});
	}
	if (requested <= MAX_BYTES_PER_RESPONSE) {
		return;
	}
	throw new ApiError(
		'RESULT_LIMIT_EXCEEDED',
		`max_response_bytes is ${String(requested)}, which is above the published ceiling of ${String(MAX_BYTES_PER_RESPONSE)}.`,
		{
			retryable: false,
			recovery: {
				action: 'reduce_request_budget',
				parameters: {
					parameter: 'max_response_bytes',
					requested,
					ceiling: MAX_BYTES_PER_RESPONSE,
				},
			},
			details: { parameter: 'max_response_bytes', requested, ceiling: MAX_BYTES_PER_RESPONSE },
		},
	);
}

/**
 * Every reason an item may be missing from a response.
 *
 * Closed union: exactly the nine values documented in docs/internal/api-contract.md.
 * Adding one is a contract change, not an implementation detail, and must be
 * documented in the same change.
 */
export const OMISSION_REASONS = [
	'max_items',
	'max_bytes',
	'deadline',
	'rate_limit',
	'path_filter',
	'depth_limit',
	'cursor',
	'not_cached',
	'retention',
] as const;

export type OmissionReason = (typeof OMISSION_REASONS)[number];

/**
 * The subset of omission reasons that this module itself can decide, i.e. the
 * ones produced by arithmetic on a `Budget`. Typing it as an `Extract` of the
 * closed union means it cannot drift out of `OMISSION_REASONS` without failing
 * to compile.
 */
export type BudgetOmissionReason = Extract<OmissionReason, 'max_bytes' | 'max_items'>;

const OMISSION_REASON_SET: ReadonlySet<string> = new Set<string>(OMISSION_REASONS);

/**
 * Narrow an untrusted value to a documented omission reason.
 *
 * Used where a reason crosses a boundary — a cache entry, a decoded response,
 * a plugin setting — so an undeclared value is rejected instead of being
 * serialised into a contract field.
 */
export function isOmissionReason(value: unknown): value is OmissionReason {
	return typeof value === 'string' && OMISSION_REASON_SET.has(value);
}

/**
 * One item that a response deliberately did not return, and the reason why.
 *
 * `omitted[]` is what lets an agent say "I found 6, here are 3, and here are the
 * 3 I left out", instead of reporting a partial picture as a complete one.
 */
export interface OmittedItem {
	readonly path: string;
	readonly reason: OmissionReason;
	/** Why the item was a candidate at all: `inbound`, `outbound`, `similar`. */
	readonly relation?: string;
}

/**
 * Build an `OmittedItem`.
 *
 * A relation is omitted from the object rather than set to `undefined`, because
 * `exactOptionalPropertyTypes` is on and a `relation: undefined` key is not the
 * same thing to a consumer as an absent key: it serialises, and it appears in
 * `Object.keys`.
 */
export function omitted(path: string, reason: OmissionReason, relation?: string): OmittedItem {
	return relation === undefined ? { path, reason } : { path, reason, relation };
}

/**
 * An immutable snapshot of one response's capacity and consumption.
 *
 * `maxBytes` and `maxItems` are what the caller asked for and the ceiling this
 * response must not exceed; `spentBytes` and `spentItems` are what has actually
 * been committed so far. Everything else is derived, so there is no way for the
 * accounting to disagree with itself.
 */
export interface Budget {
	readonly maxBytes: number;
	readonly maxItems: number;
	readonly spentBytes: number;
	readonly spentItems: number;
}

function requireCount(name: string, value: number): number {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new ApiError(
			'INVALID_ARGUMENT',
			`${name} must be a non-negative integer, received ${String(value)}.`,
			{
				retryable: false,
				recovery: {
					action: 'correct_request_parameters',
					parameters: { parameter: name, value: String(value) },
				},
			},
		);
	}
	return value;
}

/**
 * A fresh budget with nothing spent.
 *
 * Zero is accepted for either ceiling: a caller that wants a structurally
 * complete but empty response asks for it explicitly rather than being given a
 * silent default. Negative, fractional, `NaN`, and infinite ceilings are rejected
 * at the boundary rather than trusted, because every one of them would make
 * `wouldFit` return a meaningless answer.
 */
export function createBudget(maxBytes: number, maxItems: number): Budget {
	return Object.freeze({
		// These two name the **request knobs**, so they moved with the rename. Distinct from
		// `OMISSION_REASONS` above, where `'max_bytes'` and `'max_items'` are published response
		// values and stay. A refusal here has to name the field the caller can actually change,
		// so leaving them would make the error unactionable.
		maxBytes: requireCount('max_response_bytes', maxBytes),
		maxItems: requireCount('max_results', maxItems),
		spentBytes: 0,
		spentItems: 0,
	});
}

/** Bytes still available, never negative. */
export function remainingBytes(budget: Budget): number {
	return budget.maxBytes - budget.spentBytes;
}

/** Items still available, never negative. */
export function remainingItems(budget: Budget): number {
	return budget.maxItems - budget.spentItems;
}

/**
 * Whether nothing further can be spent against this budget.
 *
 * True when *either* ceiling is reached: a budget out of items is exhausted even
 * if bytes remain, because every byte spent by an assembler belongs to an item.
 */
export function isExhausted(budget: Budget): boolean {
	return remainingBytes(budget) <= 0 || remainingItems(budget) <= 0;
}

/**
 * Whether `bytes` and `items` still fit, including at the exact boundary.
 *
 * `items` defaults to 1 because every byte this module spends belongs to some
 * item, so the common question is "does this next note still fit?" A spend that
 * belongs to no item must say so by passing 0 explicitly.
 *
 * Nonsense amounts are rejected the same way `spend` rejects them. Returning
 * `false` for a `NaN` would answer "out of budget" to a caller bug, which is the
 * kind of quiet confusion this module exists to prevent.
 */
export function wouldFit(budget: Budget, bytes: number, items = 1): boolean {
	return blockingReasons(budget, bytes, items).length === 0;
}

/**
 * Which ceilings block `bytes` / `items`, in a fixed order, or an empty array.
 *
 * Both reasons are reported when both ceilings are exceeded, because both facts
 * are true and an agent deciding whether to ask for more with a larger budget
 * should not have to guess which one to raise. The return type is an `Extract` of
 * `OmissionReason`, so it cannot produce an undeclared reason.
 *
 * This is the single validation point for amounts: `wouldFit` and `spend` both
 * reach it, so there is one rule and one message for a bad number.
 */
export function blockingReasons(
	budget: Budget,
	bytes: number,
	items = 1,
): readonly BudgetOmissionReason[] {
	requireCount('bytes', bytes);
	requireCount('items', items);
	const blocked: BudgetOmissionReason[] = [];
	if (budget.spentBytes + bytes > budget.maxBytes) {
		blocked.push('max_bytes');
	}
	if (budget.spentItems + items > budget.maxItems) {
		blocked.push('max_items');
	}
	return blocked;
}

/**
 * Commit `bytes` and `items` against the budget, returning a new budget.
 *
 * An amount that does not fit is **not** added: the input budget is returned
 * unchanged, frozen and identical, so a caller that ignores the result cannot
 * overshoot the ceiling by accident. The caller is expected to check
 * `wouldFit` first, or to inspect the result; either way the ceiling holds.
 */
export function spend(budget: Budget, bytes: number, items = 1): Budget {
	if (!wouldFit(budget, bytes, items)) {
		return budget;
	}
	return Object.freeze({
		maxBytes: budget.maxBytes,
		maxItems: budget.maxItems,
		spentBytes: budget.spentBytes + bytes,
		spentItems: budget.spentItems + items,
	});
}

/**
 * What the response reports back: what was requested and what was returned, for
 * both units.
 *
 * This is the `meta.budget` shape in docs/internal/context-retrieval.md, so it is defined
 * here once rather than re-declared per endpoint. A caller that can see what it
 * spent can throttle itself instead of discovering the limit by hitting it.
 */
export interface BudgetReport {
	readonly requested_bytes: number;
	readonly returned_bytes: number;
	readonly requested_items: number;
	readonly returned_items: number;
}

export function budgetReport(budget: Budget): BudgetReport {
	return {
		requested_bytes: budget.maxBytes,
		returned_bytes: budget.spentBytes,
		requested_items: budget.maxItems,
		returned_items: budget.spentItems,
	};
}