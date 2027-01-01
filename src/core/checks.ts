/** Every mistake of a request in one refusal, so an agent does not find them one call at a time. */

import { ApiError, isApiError } from '../errors.js';

/**
 * Run every check and return what each one gave. A single refusal is thrown as it is, with its own code.
 *
 * Only for checks of the request itself: they all run, and the code of a joined refusal is `INVALID_ARGUMENT`.
 */
export function checkAll<T extends object>(checks: { readonly [Name in keyof T]: () => T[Name] }): T {
	const refusals: ApiError[] = [];
	const values: Partial<T> = {};
	for (const name of Object.keys(checks) as (keyof T)[]) {
		try {
			values[name] = checks[name]();
		} catch (error: unknown) {
			if (!isApiError(error)) {
				throw error;
			}
			refusals.push(error);
		}
	}
	const [only] = refusals;
	if (only === undefined) {
		return values as T;
	}
	if (refusals.length === 1) {
		throw only;
	}
	const fields = refusals.flatMap(fieldsOf);
	const messages = refusals.map((refusal) => {
		const named = fieldsOf(refusal);
		// A joined one inside names its fields already.
		return named.length === 1 ? `${String(named[0])}: ${refusal.message}` : refusal.message;
	});
	throw new ApiError('INVALID_ARGUMENT', messages.join(' '), {
		retryable: false,
		recovery: { action: 'correct_request_parameters', parameters: { fields } },
		details: { fields },
	});
}

function fieldsOf({ recovery }: ApiError): readonly unknown[] {
	const { field, parameter, fields } = recovery?.parameters ?? {};
	return Array.isArray(fields) ? fields : [field ?? parameter];
}
