import { describe, expect, it } from 'vitest';

import {
	blockingReasons,
	budgetReport,
	createBudget,
	isExhausted,
	isOmissionReason,
	OMISSION_REASONS,
	omitted,
	remainingBytes,
	remainingItems,
	spend,
	wouldFit,
} from '../../src/core/budget.js';
import { ApiError } from '../../src/types.js';

describe('omission reasons', () => {
	it('is exactly the nine documented values and nothing else', () => {
		expect(OMISSION_REASONS.length).toBe(9);
		expect([...OMISSION_REASONS]).toEqual([
			'max_items',
			'max_bytes',
			'deadline',
			'rate_limit',
			'path_filter',
			'depth_limit',
			'cursor',
			'not_cached',
			'retention',
		]);
	});

	it('recognises every declared reason and rejects anything else', () => {
		for (const reason of OMISSION_REASONS) {
			expect(isOmissionReason(reason)).toBe(true);
		}
		expect(isOmissionReason('timeout')).toBe(false);
		expect(isOmissionReason('MAX_BYTES')).toBe(false);
		expect(isOmissionReason(undefined)).toBe(false);
		expect(isOmissionReason(7)).toBe(false);
	});

	it('names an item without inventing a reason', () => {
		const item = omitted('Projects/Old-Plan.md', 'max_items', 'inbound');
		expect(item).toEqual({ path: 'Projects/Old-Plan.md', reason: 'max_items', relation: 'inbound' });
	});

	it('omits the relation key entirely when there is no relation', () => {
		const item = omitted('Projects/Archive.md', 'max_bytes');
		expect(item).toEqual({ path: 'Projects/Archive.md', reason: 'max_bytes' });
		expect(Object.keys(item)).not.toContain('relation');
	});
});

describe('wouldFit', () => {
	const budget = createBudget(100, 3);

	it('accepts the exact byte boundary', () => {
		expect(wouldFit(budget, 100, 1)).toBe(true);
	});

	it('accepts one byte under the boundary', () => {
		expect(wouldFit(budget, 99, 1)).toBe(true);
	});

	it('rejects one byte over the boundary', () => {
		expect(wouldFit(budget, 101, 1)).toBe(false);
	});

	it('rejects one item over the limit even when the bytes would fit', () => {
		expect(wouldFit(budget, 1, 4)).toBe(false);
		expect(wouldFit(budget, 1, 3)).toBe(true);
	});

	it('counts a spent budget, not just the ceiling', () => {
		const spent = spend(budget, 100, 1);
		expect(wouldFit(spent, 1, 1)).toBe(false);
		expect(wouldFit(spend(budget, 90, 1), 10, 1)).toBe(true);
		expect(wouldFit(spend(budget, 90, 1), 11, 1)).toBe(false);
	});

	it('charges one item by default, so a caller cannot overrun max_results', () => {
		expect(wouldFit(spend(budget, 1, 3), 1)).toBe(false);
		expect(wouldFit(spend(budget, 1, 3), 1, 0)).toBe(true);
	});

	it('accepts a zero-byte, zero-item spend when it is explicit', () => {
		expect(wouldFit(budget, 0, 0)).toBe(true);
	});
});

describe('spend', () => {
	it('never exceeds the byte ceiling', () => {
		const budget = createBudget(100, 10);
		const after = spend(budget, 101, 1);
		expect(after.spentBytes).toBe(0);
		expect(after).toBe(budget);
	});

	it('never exceeds the item ceiling', () => {
		const budget = createBudget(1000, 2);
		const oneItem = spend(budget, 10, 1);
		const after = spend(oneItem, 10, 2);
		expect(after).toBe(oneItem);
		expect(after.spentItems).toBe(1);
		expect(after.spentBytes).toBe(10);
	});

	it('leaves the input budget unmutated', () => {
		const budget = createBudget(100, 5);
		const after = spend(budget, 40, 2);
		expect(after).not.toBe(budget);
		expect(after.spentBytes).toBe(40);
		expect(after.spentItems).toBe(2);
		expect(budget.spentBytes).toBe(0);
		expect(budget.spentItems).toBe(0);
		expect(Object.isFrozen(budget)).toBe(true);
		expect(Object.isFrozen(after)).toBe(true);
	});

	it('reports bytes and items spent separately', () => {
		const after = spend(createBudget(500, 500), 12, 1);
		expect(after.spentBytes).toBe(12);
		expect(after.spentItems).toBe(1);
	});

	it('exhausts bytes before items when bytes run out first', () => {
		let budget = createBudget(30, 10);
		budget = spend(budget, 25, 1);
		expect(isExhausted(budget)).toBe(false);
		budget = spend(budget, 5, 1);
		expect(remainingBytes(budget)).toBe(0);
		expect(remainingItems(budget)).toBe(8);
		expect(isExhausted(budget)).toBe(true);
		expect(wouldFit(budget, 1, 0)).toBe(false);
	});

	it('exhausts items before bytes when items run out first', () => {
		let budget = createBudget(300, 2);
		budget = spend(budget, 10, 1);
		budget = spend(budget, 10, 1);
		expect(remainingItems(budget)).toBe(0);
		expect(remainingBytes(budget)).toBe(280);
		expect(isExhausted(budget)).toBe(true);
		expect(wouldFit(budget, 10, 1)).toBe(false);
	});
});

describe('boundary rejection', () => {
	const reject = (run: () => unknown): ApiError => {
		try {
			run();
		} catch (error) {
			expect(error).toBeInstanceOf(ApiError);
			return error as ApiError;
		}
		throw new Error('expected the call to be rejected');
	};

	it('rejects a negative budget', () => {
		const error = reject(() => createBudget(-1, 10));
		expect(error.code).toBe('INVALID_ARGUMENT');
		expect(error.message).toContain('max_response_bytes');
	});

	it('rejects a negative item ceiling', () => {
		const error = reject(() => createBudget(10, -1));
		expect(error.message).toContain('max_results');
	});

	it('rejects NaN and Infinity ceilings', () => {
		expect(reject(() => createBudget(Number.NaN, 1)).code).toBe('INVALID_ARGUMENT');
		expect(reject(() => createBudget(Number.POSITIVE_INFINITY, 1)).code).toBe('INVALID_ARGUMENT');
		expect(reject(() => createBudget(1, Number.NaN)).code).toBe('INVALID_ARGUMENT');
		expect(reject(() => createBudget(1, Number.POSITIVE_INFINITY)).code).toBe('INVALID_ARGUMENT');
	});

	it('rejects a fractional ceiling, because bytes and items are whole', () => {
		expect(reject(() => createBudget(1.5, 1)).code).toBe('INVALID_ARGUMENT');
	});

	it('rejects a negative, NaN, or infinite spend rather than clamping it', () => {
		const budget = createBudget(100, 10);
		expect(reject(() => spend(budget, -1, 1)).code).toBe('INVALID_ARGUMENT');
		expect(reject(() => spend(budget, Number.NaN, 1)).code).toBe('INVALID_ARGUMENT');
		expect(reject(() => spend(budget, Number.POSITIVE_INFINITY, 1)).code).toBe('INVALID_ARGUMENT');
		expect(reject(() => spend(budget, 1, -1)).code).toBe('INVALID_ARGUMENT');
		expect(reject(() => spend(budget, 1, Number.NaN)).code).toBe('INVALID_ARGUMENT');
		expect(reject(() => wouldFit(budget, -1, 1)).code).toBe('INVALID_ARGUMENT');
		expect(reject(() => wouldFit(budget, 1, Number.NaN)).code).toBe('INVALID_ARGUMENT');
	});

	it('leaves the budget untouched when a spend is rejected', () => {
		const budget = createBudget(100, 10);
		reject(() => spend(budget, -1, 1));
		expect(budget.spentBytes).toBe(0);
		expect(budget.spentItems).toBe(0);
	});

	it('names the offending parameter in the recovery hint', () => {
		const error = reject(() => createBudget(10, -3));
		expect(error.recovery?.action).toBe('correct_request_parameters');
		// The knob, not the omission reason: a caller can only act on a field it can send, and
		// `max_items` survives only as a `meta.omitted[].reason` value.
		expect(error.recovery?.parameters).toEqual({ parameter: 'max_results', value: '-3' });
		expect(error.retryable).toBe(false);
	});
});

describe('blockingReasons', () => {
	it('names the ceiling that stopped the spend', () => {
		const budget = createBudget(100, 3);
		expect(blockingReasons(budget, 101, 1)).toEqual(['max_bytes']);
		expect(blockingReasons(budget, 10, 4)).toEqual(['max_items']);
		expect(blockingReasons(budget, 101, 4)).toEqual(['max_bytes', 'max_items']);
		expect(blockingReasons(budget, 10, 1)).toEqual([]);
	});

	it('can only ever name documented reasons', () => {
		const budget = createBudget(100, 3);
		for (const reason of blockingReasons(budget, 1000, 99)) {
			expect(OMISSION_REASONS).toContain(reason);
			expect(isOmissionReason(reason)).toBe(true);
		}
	});
});

describe('budgetReport', () => {
	it('reports requested against returned for both units', () => {
		const report = budgetReport(spend(spend(createBudget(50000, 20), 18340, 3), 0, 0));
		expect(report).toEqual({
			requested_bytes: 50000,
			returned_bytes: 18340,
			requested_items: 20,
			returned_items: 3,
		});
	});

	it('reports a full budget as zero returned', () => {
		expect(budgetReport(createBudget(100, 5))).toEqual({
			requested_bytes: 100,
			returned_bytes: 0,
			requested_items: 5,
			returned_items: 0,
		});
	});

	it('never reports more returned than requested, even after a rejected spend', () => {
		const budget = spend(createBudget(100, 2), 90, 2);
		const report = budgetReport(spend(budget, 1000, 1000));
		expect(report.returned_bytes).toBeLessThanOrEqual(report.requested_bytes);
		expect(report.returned_items).toBeLessThanOrEqual(report.requested_items);
	});
});