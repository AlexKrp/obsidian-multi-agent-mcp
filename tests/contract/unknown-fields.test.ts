/** A field no route knows is refused by name: an ignored limit would cost an agent the whole note. */

import { describe, expect, it } from 'vitest';

import { buildOpenApiDocument } from '../../src/contract/document.js';
import { appWithMockVault, readFailure } from './fixtures.js';

interface Operation {
	readonly operationId: string;
	readonly parameters?: readonly { readonly in: string }[];
	readonly requestBody?: object;
}

const TAKES_INPUT = Object.entries(buildOpenApiDocument().paths ?? {}).flatMap(([path, methods]) =>
	Object.entries(methods as Record<string, Operation>)
		.filter(([, { parameters = [], requestBody }]) => requestBody !== undefined || parameters.some((each) => each.in === 'query'))
		.map(([method, { operationId, requestBody }]) => ({ operationId, path, method: method.toUpperCase(), body: requestBody !== undefined })),
);

/** Opening a session is the one thing that takes a role credential. */
const ROLE = { credentialId: 'cred_1', parentId: null, label: 'team', tier: 'scoped', scopes: [], expiresAt: null, limit: null } as const;

const ask = async (path: string, method: string, body: object | null, query = ''): Promise<Response> =>
	appWithMockVault({}, path === '/v1/sessions' ? { auth: { identify: () => Promise.resolve(ROLE) } } : {}).app.request(`${path}${query}`, {
		method,
		headers: { authorization: 'Bearer aic_test', 'content-type': 'application/json' },
		...(body === null ? {} : { body: JSON.stringify(body) }),
	});

describe('an unknown field', () => {
	it('covers every route that takes input', () => {
		expect(TAKES_INPUT.length).toBeGreaterThanOrEqual(18);
	});

	it.each(TAKES_INPUT)('is refused by name on $operationId', async ({ path, method, body }) => {
		const answer = await readFailure(await ask(path, method, body ? { surprise: 1 } : null, body ? '' : '?surprise=1'), 400, 'INVALID_ARGUMENT');
		expect(answer.error.message).toContain('Not a field of this request: surprise.');
	});

	it('is named with where it is, inside an operation', async () => {
		const answer = await readFailure(
			await ask('/v1/changes/plan', 'POST', {
				path: 'A.md', expected_revision: 'x', operation: { type: 'append_to_section', content: 'x', position: 'end' },
			}),
			400,
			'INVALID_ARGUMENT',
		);
		expect(answer.error.message).toBe('Not a field of this request: operation.position.');
	});

	it('cannot make the refusal long', async () => {
		const many = Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`${String(index)}${'x'.repeat(100)}`, 1]));
		const answer = await ask('/v1/search/text', 'POST', many);
		expect(answer.status).toBe(400);
		expect((await answer.text()).length).toBeLessThan(4_000);
	});
});
