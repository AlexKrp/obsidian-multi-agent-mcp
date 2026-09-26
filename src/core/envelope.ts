/**
 * The shared response envelope.
 *
 * Both adapters serialise exactly these shapes, so an agent sees one contract
 * regardless of transport. Adapters may add transport-specific headers, never a
 * different body shape.
 */

import {
	API_VERSION,
	type ApiError,
	type ErrorEnvelope,
	type Envelope,
	type ResponseMeta,
	type SuccessEnvelope,
} from '../types.js';

export interface RequestContext {
	readonly requestId: string;
	readonly warnings?: readonly string[];
}

export function buildMeta(context: RequestContext): ResponseMeta {
	return {
		request_id: context.requestId,
		api_version: API_VERSION,
		warnings: context.warnings ?? [],
	};
}

export function success<T>(data: T, context: RequestContext): SuccessEnvelope<T> {
	return { ok: true, data, meta: buildMeta(context) };
}

/**
 * Serialise a core error. Only the code, message, retryability, and recovery
 * hint cross the boundary — never a stack trace, a host path, or a raw
 * third-party message.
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

export type { Envelope };
