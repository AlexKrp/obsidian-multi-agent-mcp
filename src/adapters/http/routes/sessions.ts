/**
 * `POST /v1/sessions` — exchange a role credential for a session.
 *
 * The only route that takes a role credential, and the only thing one can do. The session gets
 * the role's scopes and cannot ask for more, so this grants nothing a person did not already
 * grant. See docs/internal/credentials.md, "How a session opens".
 */

import { createRoute, z } from '@hono/zod-openapi';

import { success } from '../../../core/envelope.js';
import { normalizeVaultPath } from '../../../core/vault/paths.js';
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
		rights: z.enum(['read', 'write']).optional().openapi({
			description:
				'"read" for a session that cannot change notes. Left out: everything the role credential holds, but ' +
				'"read" with a "lead" credential, or when a session opens this one for another agent, which never deletes. ' +
				'With a "lead" credential, "write" needs a name and asks the user, and the session only reads until they agree.',
		}),
		folder: z.string().min(1).optional().openapi({
			description: 'Changes are only possible in this folder. Needs rights to be "write". Reading is not limited.',
			example: 'Projects/Roadmap',
		}),
	})
	.openapi('OpenSessionRequest');

const sessionSchema = z
	.object({
		credential_id: z.string().openapi({ example: 'sess_91be2c04d7a3f581' }),
		parent_id: z.string().openapi({ description: 'The role credential that opened it.' }),
		opened_by: z.string().nullable().openapi({ description: 'The session that opened this one. Null when the role credential did.' }),
		label: z.string().openapi({ description: "The role credential's label." }),
		name: z.string().nullable(),
		scopes: readonlyArray(z.string()),
		folder: z.string().nullable().openapi({ description: 'The only folder it can change notes in. Null is no limit.' }),
		waiting_for_user: z.boolean().openapi({ description: 'True until the user allows or refuses it to change notes. Until then it only reads.' }),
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
		'after one hour unused or when the plugin reloads, and dies with its role credential. ' +
		'Send a session token instead of the role credential to open a session for another agent, with the same ' +
		'rights or fewer. It ends with the session that opened it, and cannot open others.',
	request: {
		body: { required: true, content: { 'application/json': { schema: requestSchema } } },
	},
	responses: {
		201: {
			description: 'The new session and its token.',
			...jsonBody(successEnvelope(sessionSchema, 'SessionResponse')),
		},
		400: errorRefusal(400, ['INVALID_ARGUMENT', 'INVALID_PATH'], 'A body that is not valid JSON, a name that is too long, a bad folder, a folder without rights "write", or "write" asked without a name.'),
		401: errorRefusal(401, ['AUTH_REQUIRED'], 'The token is not a live role credential or session.'),
		403: errorRefusal(403, ['PERMISSION_DENIED'], 'More rights than the caller may pass on, a session that was itself opened by one, or a user who said no.'),
		413: errorRefusal(413, ['FILE_TOO_LARGE'], 'A body over the body limit.'),
		415: errorRefusal(415, ['UNSUPPORTED_MEDIA_TYPE'], 'A Content-Type other than application/json.'),
		429: errorRefusal(429, ['RATE_LIMITED'], 'The role credential has too many live sessions, or one that waits for the user.'),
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
				{ ...coreRouteRequirement(), credential: 'role_or_session' },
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
			const { name, rights, folder } = c.req.valid('json');
			const { session, token } = services.sessions.open(caller.identity.credentialId, name ?? null, {
				rights,
				folder: folder === undefined ? undefined : normalizeVaultPath(folder.replace(/\/$/, ''), services.pathNormaliser, 'open_session'),
			});

			mount.journal.append(
				{
					operation: 'session_opened',
					actor: actorOf(
						{ ...caller.identity, credentialId: session.id, parentId: session.parentId, tier: 'session' },
						c.req.raw,
					),
					path: null,
					result: 'accepted',
					detail: { request_id: caller.requestId, credential_label: session.label, session_name: session.name, opened_by: session.openedBy, folder: session.limit?.folder ?? null },
				},
				mount.environment.now(),
			);

			return c.json(
				success(
					{
						credential_id: session.id,
						parent_id: session.parentId,
						opened_by: session.openedBy,
						label: session.label,
						name: session.name,
						scopes: session.scopes,
						folder: session.limit?.folder ?? null,
						waiting_for_user: session.asked === 'waiting',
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
