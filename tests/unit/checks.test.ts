import { describe, expect, it } from 'vitest';

import { checkAll } from '../../src/core/checks.js';
import { ApiError } from '../../src/errors.js';

const refuse = (code: 'INVALID_PATH' | 'RESULT_LIMIT_EXCEEDED', parameters: Record<string, unknown>) => (): never => {
	throw new ApiError(code, 'No.', { recovery: { action: 'x', parameters } });
};
const thrown = (act: () => unknown): unknown => {
	try {
		return act();
	} catch (error: unknown) {
		return error;
	}
};

describe('checkAll', () => {
	it('returns what every check gave', () => {
		expect(checkAll({ one: () => 1, two: () => 'b' })).toEqual({ one: 1, two: 'b' });
	});

	it('throws a single refusal as it is', () => {
		expect(thrown(() => checkAll({ a: refuse('RESULT_LIMIT_EXCEEDED', { parameter: 'a' }), b: () => 1 }))).toMatchObject({
			code: 'RESULT_LIMIT_EXCEEDED',
			recovery: { action: 'x', parameters: { parameter: 'a' } },
		});
	});

	it('joins several, and those of a check inside', () => {
		const inner = () => checkAll({ b: refuse('INVALID_PATH', { field: 'b' }), c: refuse('INVALID_PATH', { field: 'c' }) });
		expect(thrown(() => checkAll({ a: refuse('RESULT_LIMIT_EXCEEDED', { parameter: 'a' }), inner }))).toMatchObject({
			code: 'INVALID_ARGUMENT',
			message: 'a: No. b: No. c: No.',
			recovery: { action: 'correct_request_parameters', parameters: { fields: ['a', 'b', 'c'] } },
		});
	});

	it('does not hide a fault of ours', () => {
		const fault = new TypeError('broken');
		expect(thrown(() => checkAll({ a: refuse('INVALID_PATH', { field: 'a' }), b: () => { throw fault; } }))).toBe(fault);
	});
});
