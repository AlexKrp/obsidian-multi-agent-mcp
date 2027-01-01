/** Search by meaning. The ranking is in `src/core/search/semantic.ts`, the index in Smart Connections. */

import { createRoute, z } from '@hono/zod-openapi';

import { scopeExtension } from '../../../core/auth/scopes.js';
import { budgetReport, createBudget, omitted, requireAcceptableByteBudget, type OmittedItem } from '../../../core/budget.js';
import { checkAll } from '../../../core/checks.js';
import { buildContentMeta, chargeEnvelope } from '../../../core/envelope.js';
import { scanReport } from '../../../core/search/scan.js';
import { searchSemantic } from '../../../core/search/semantic.js';
import { ApiError } from '../../../errors.js';
import { requireVault, type ResolvedAppServices } from '../app.js';
import { maxBytesField, requestDeadlineMsHeader } from '../budget.js';
import { REQUEST_DEADLINE_MS_HEADER } from '../middleware.js';
import { errorRefusal, jsonBody, SESSION_REFUSALS } from '../schema.js';
import { resultList, searchEnvelope, semanticMetaSchema } from '../search-schema.js';
import { deadlineRequirement, guardFor, type RouteMount } from './mount.js';
import { offer, resolveNotePath } from './note-read.js';
import { admitVaultRead } from './search-runtime.js';

const requestSchema = z
	.strictObject({
		query: z.string().max(2_000).optional().openapi({
			description: 'What to look for, as a question or a sentence. Send this or related_to.',
			example: 'how we decide what goes into a release',
		}),
		related_to: z.string().min(1).optional().openapi({
			description: 'Path of a note, to find the notes closest to it in meaning, linked or not.',
			example: 'Projects/Roadmap.md',
		}),
		path_prefix: z.string().optional().openapi({
			description: 'One folder to look in, subfolders included.',
			example: 'Projects',
		}),
		max_results: z.number().int().min(1).max(50).optional().default(10).openapi({ description: 'Most notes to return. There are no pages.' }),
		max_response_bytes: maxBytesField,
	})
	.openapi('SearchSemanticRequest');

const resultSchema = z
	.object({
		path: z.string(),
		title: z.string().openapi({ description: 'File name without the extension.' }),
		score: z.number().openapi({
			description: 'Closeness in meaning. Only the order matters: every search has a closest note, even when none fits.',
		}),
		heading: z.string().nullable().openapi({ description: 'The heading above the closest section. Null when there is none, or no section is indexed.' }),
		offset: z.number().int().nonnegative().openapi({
			description: 'Where that section starts. Pass it to read_note as content_from.',
		}),
		snippet: z.string().optional().openapi({ description: 'How the section starts. Absent when stale.' }),
		stale: z.boolean().openapi({
			description: 'The note changed after it was indexed, so the score describes older text and there is no section.',
		}),
		updated_at: z.string(),
		revision: z.string(),
	})
	.openapi('SemanticSearchResult');

export const semanticRoute = createRoute({
	method: 'post',
	path: '/v1/search/semantic',
	operationId: 'search_semantic',
	tags: ['search'],
	summary: 'Find notes by meaning, or notes related to one note.',
	description:
		'One result for each note, with its closest section. Served by the index of the Smart Connections plugin, so it needs ' +
		'that plugin and the "search" feature. Notes missing from the index are counted in meta.scan.unindexed. It never ' +
		'falls back to a word search.',
	...scopeExtension('search:read'),
	request: {
		body: { required: true, content: { 'application/json': { schema: requestSchema } } },
		headers: z.object({ [REQUEST_DEADLINE_MS_HEADER]: requestDeadlineMsHeader.optional() }),
	},
	responses: {
		200: {
			description: 'The closest notes, closest first.',
			...jsonBody(searchEnvelope(z.object({ results: resultList(resultSchema) }), 'SearchSemanticResponse', semanticMetaSchema)),
		},
		400: errorRefusal(400, ['INVALID_ARGUMENT', 'INVALID_PATH'], 'Both or neither of query and related_to, or a bad path.'),
		404: errorRefusal(404, ['NOTE_NOT_FOUND'], 'The vault holds no note at related_to.'),
		413: errorRefusal(413, ['RESULT_LIMIT_EXCEEDED', 'FILE_TOO_LARGE'], 'A budget or a body over its published limit.'),
		415: errorRefusal(415, ['UNSUPPORTED_MEDIA_TYPE'], 'A Content-Type other than application/json.'),
		429: errorRefusal(429, ['RATE_LIMITED'], 'The read budget or the concurrency cap refused on arrival.'),
		...SESSION_REFUSALS,
		503: errorRefusal(
			503,
			['TRANSPORT_DISABLED', 'FEATURE_DISABLED', 'INTEGRATION_UNAVAILABLE'],
			'The listener or the feature is off, or Smart Connections is missing or not ready.',
		),
		500: errorRefusal(500, ['INTERNAL_ERROR'], 'A fault on this side.'),
	},
});

const PROVENANCE = {
	requested_mode: 'semantic',
	used_mode: 'semantic',
	provider: 'smart-connections',
	index_revision: null,
	degraded: false,
} as const;

export function registerSemantic(mount: RouteMount, services: ResolvedAppServices): void {
	const middleware = guardFor(mount.chain, deadlineRequirement('search:read'), mount.journal, mount.environment, 'search_semantic');
	mount.app.openapi({ ...semanticRoute, middleware }, async (c) => {
		const body = c.req.valid('json');
		const { identity, deadlineAtMs, envelope } = c.get('caller');
		const { semantic } = services;
		if (semantic === null) {
			throw new ApiError('INTERNAL_ERROR', 'No semantic index is composed into this app.', { retryable: false });
		}
		const at = (path: string, field: string): string => resolveNotePath(path, services.pathNormaliser, field);
		const prefix = (body.path_prefix ?? '').replace(/\/$/, '');
		const { related_to, path_prefix } = checkAll({
			max_response_bytes: () => requireAcceptableByteBudget(body.max_response_bytes),
			related_to: () => (body.related_to === undefined ? undefined : at(body.related_to, 'related_to')),
			path_prefix: () => (prefix === '' ? '' : at(prefix, 'path_prefix')),
		});
		const started = services.environment.now();
		const admission = await admitVaultRead(services, identity.credentialId, deadlineAtMs);
		try {
			const answer = await searchSemantic(
				{
					query: body.query,
					related_to,
					path_prefix,
					max_results: body.max_results,
				},
				{
					semantic,
					yieldToEventLoop: () => services.yieldToEventLoop(),
					files: requireVault(services).files,
					gate: { enabled: services.features.enabled(), dependencies: services.features.dependencies() },
					charge: () => admission.stopReason() === null && admission.charge(),
				},
			);
			services.sessions?.recordRead(identity.credentialId, null);

			let budget = createBudget(body.max_response_bytes, body.max_results);
			const results: (typeof answer.items)[number][] = [];
			const left: OmittedItem[] = [];
			for (const item of answer.items) {
				const taken = offer(budget, item);
				budget = taken.budget;
				if (taken.taken) {
					results.push(item);
				} else {
					left.push(omitted(item.path, taken.reason ?? 'max_bytes'));
				}
			}
			if (answer.stoppedAt !== null) {
				left.push(omitted(answer.stoppedAt, admission.stopReason() ?? 'rate_limit'));
			}
			const warnings =
				answer.unindexed === 0
					? []
					: [`${String(answer.unindexed)} of ${String(answer.notes)} notes are not in the index: new, very short, or excluded in Smart Connections.`];
			return c.json(
				chargeEnvelope({
					ok: true as const,
					data: { results },
					meta: {
						...buildContentMeta({ ...envelope, warnings }, { report: budgetReport(budget), omitted: left }),
						search: PROVENANCE,
						scan: scanReport({
							files_considered: answer.notes - answer.unindexed,
							files_read: answer.reads,
							files_matched: answer.items.length,
							unindexed: answer.unindexed,
							elapsed_ms: Math.max(0, services.environment.now() - started),
							result_cache: 'miss',
						}),
					},
				}),
				200,
			);
		} finally {
			admission.release();
		}
	});
}
