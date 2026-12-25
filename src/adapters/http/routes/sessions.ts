/**
 * `POST /v1/sessions` — exchange a role credential for a session.
 *
 * The only route that takes a role credential, and the only thing one can do. The session gets
 * the role's scopes and cannot ask for more, so this grants nothing a person did not already
 * grant. See docs/credentials.md, "How a session opens".
 */

import { createRoute, z } from '@hono/zod-openapi';

import { success } from '../../../core/envelope.js';
import { ApiError } from '../../../errors.js';
import type { ResolvedAppServices } from '../app.js';
import { errorRefusal, jsonBody, readonlyArray, successEnvelope } from '../schema.js';
import { actorOf, coreRouteRequirement, guardFor, type RouteMount } from './mount.js';

const requestSchema = z
	.strictObject({
		name: z.string().trim().min(1).max(64).optional().openapi({
			description:
				'What to call this session, such as "lead" or "research-2". Shown to the user and ' +
				'journalled as an untrusted hint; it decides nothing.',
		}),
	})
	.openapi('OpenSessionRequest');

const sessionSchema = z
	.object({
		credential_id: z.string().openapi({ example: 'sess_91be2c04d7a3f581' }),
		parent_id: z.string().openapi({ description: 'The role credential that opened it.' }),
		label: z.string().openapi({ description: "The role credential's label." }),
		name: z.string().nullable(),
		scopes: readonlyArray(z.string()),
		expires_at: z.string().openapi({
			description: 'ISO 8601. Moves forward with each request, up to the expiry of the role credential.',
		}),
		token: z.string().openapi({
			description: 'Send as "Authorization: Bearer <token>" on every later request. Returned only here.',
		}),
	})
	.openapi('Session');

export const route = createRoute({
	method: 'post',
	path: '/v1/sessions',
	operationId: 'open_session',
	tags: ['sessions'],
	summary: 'Open a session with a role credential.',
	description:
		'Send the role credential the user created in settings, once, and use the returned token from ' +
		'then on. Every other route except GET /v1/capabilities needs a session. One session per agent: ' +
		'limits and the audit journal are kept per session. A session has the scopes of its role, ends ' +
		'after one hour unused or when the plugin reloads, and dies with its role credential.',
	request: {
		body: { required: true, content: { 'application/json': { schema: requestSchema } } },
	},
	responses: {
		201: {
			description: 'The new session and its token.',
			...jsonBody(successEnvelope(sessionSchema, 'SessionResponse')),
		},
		400: errorRefusal(400, ['INVALID_ARGUMENT'], 'A body that is not valid JSON, or a name that is too long.'),
		401: errorRefusal(401, ['AUTH_REQUIRED'], 'The token is not a live role credential.'),
		413: errorRefusal(413, ['FILE_TOO_LARGE'], 'A body over the body limit.'),
		415: errorRefusal(415, ['UNSUPPORTED_MEDIA_TYPE'], 'A Content-Type other than application/json.'),
		429: errorRefusal(429, ['RATE_LIMITED'], 'The role credential has too many live sessions.'),
		503: errorRefusal(503, ['TRANSPORT_DISABLED'], 'The REST listener is switched off.'),
		500: errorRefusal(500, ['INTERNAL_ERROR'], 'A fault on this side.'),
	},
});

export function registerSessions(mount: RouteMount, services: ResolvedAppServices): void {
	mount.app.openapi(
		{
			...route,
			middleware: guardFor(
				mount.chain,
				{ ...coreRouteRequirement(), credential: 'role' },
				mount.journal,
				mount.environment,
				'open_session',
			),
		},
		(c) => {
			if (services.sessions === null) {
				throw new ApiError('INTERNAL_ERROR', 'No session store is composed into this app.', { retryable: false });
			}
			const caller = c.get('caller');
			const { session, token } = services.sessions.open(
				caller.identity.credentialId,
				c.req.valid('json').name ?? null,
			);

			mount.journal.append(
				{
					operation: 'session_opened',
					actor: actorOf(
						{ ...caller.identity, credentialId: session.id, parentId: session.parentId, tier: 'session' },
						c.req.raw,
					),
					path: null,
					result: 'accepted',
					detail: { request_id: caller.requestId, credential_label: session.label, session_name: session.name },
				},
				mount.environment.now(),
			);

			return c.json(
				success(
					{
						credential_id: session.id,
						parent_id: session.parentId,
						label: session.label,
						name: session.name,
						scopes: session.scopes,
						expires_at: new Date(session.expiresAt).toISOString(),
						token,
					},
					caller.envelope,
				),
				201,
			);
		},
	);
}
