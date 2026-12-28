/** Dataview queries. The rules are in `src/core/search/dataview.ts`, the index and the language in the Dataview plugin. */

import { createRoute, z } from '@hono/zod-openapi';

import { scopeExtension } from '../../../core/auth/scopes.js';
import { blockingReasons, budgetReport, createBudget, omitted, requireAcceptableByteBudget, spend, type OmittedItem } from '../../../core/budget.js';
import { buildContentMeta, chargeEnvelope } from '../../../core/envelope.js';
import { createTurns, queryDataview, type MissingNotes } from '../../../core/search/dataview.js';
import { byteCostOf } from '../../../core/search/scan.js';
import { LIMITS } from '../../../core/limits.js';
import { ApiError } from '../../../errors.js';
import { requireVault, type ResolvedAppServices } from '../app.js';
import { maxBytesField, requestDeadlineMsHeader } from '../budget.js';
import { REQUEST_DEADLINE_MS_HEADER } from '../middleware.js';
import { errorRefusal, jsonBody, SESSION_REFUSALS } from '../schema.js';
import { dataviewMetaSchema, resultList, searchEnvelope } from '../search-schema.js';
import { deadlineRequirement, guardFor, type RouteMount } from './mount.js';
import { admitVaultRead, requireSearchRuntime } from './search-runtime.js';

const requestSchema = z
	.strictObject({
		query: z.string().min(1).max(4_000).openapi({
			description:
				'A Dataview query that starts with TABLE, LIST, or TASK, and says FROM where. Not allowed: csv(, regextest, ' +
				'regexmatch, regexreplace, and split.',
			example: 'TABLE status, due FROM "Projects" WHERE status != "done" SORT due',
		}),
		max_results: z.number().int().min(1).max(200).optional().default(50).openapi({ description: 'Most rows to return. There are no pages.' }),
		max_response_bytes: maxBytesField,
	})
	.openapi('QueryDataviewRequest');

const tableSchema = z.object({
	columns: resultList(z.string()).openapi({
		description:
			'The first is note, or group after GROUP BY. For TABLE the names from the query follow, for LIST value when it has one. ' +
			'For TASK they are note, heading, task, completed, and more when a task goes on below its first line.',
	}),
	rows: resultList(resultList(z.unknown())).openapi({
		description:
			'One value for each column. A note or link is its path, a date or duration ISO 8601. "task" is the first line of the ' +
			'task as it stands in the note, unless there are unusual spaces around the box, and "more" the lines below it without ' +
			'their indent, which end with … after 200 characters. A heading is without its formatting. ' +
			'What has no JSON form is null.',
	}),
});

export const dataviewRoute = createRoute({
	method: 'post',
	path: '/v1/search/dataview',
	operationId: 'query_dataview',
	tags: ['search'],
	summary: 'Run a Dataview query.',
	description:
		'A table of notes, a list, or tasks, in one shape. Needs the Dataview plugin and the "dataview" feature. A query changes ' +
		'nothing. Dataview leaves out a row whose calculation fails and does not say so.',
	...scopeExtension('search:read'),
	request: {
		body: { required: true, content: { 'application/json': { schema: requestSchema } } },
		headers: z.object({ [REQUEST_DEADLINE_MS_HEADER]: requestDeadlineMsHeader.optional() }),
	},
	responses: {
		200: {
			description: 'The rows, in the order of the query.',
			...jsonBody(searchEnvelope(tableSchema, 'QueryDataviewResponse', dataviewMetaSchema)),
		},
		400: errorRefusal(400, ['INVALID_ARGUMENT'], 'A query that Dataview cannot read, that fails for every row, or that is not allowed.'),
		413: errorRefusal(413, ['RESULT_LIMIT_EXCEEDED', 'FILE_TOO_LARGE'], 'A budget or a body over its published limit.'),
		415: errorRefusal(415, ['UNSUPPORTED_MEDIA_TYPE'], 'A Content-Type other than application/json.'),
		429: errorRefusal(429, ['RATE_LIMITED'], 'The read budget or the concurrency cap refused on arrival, or its turn did not come within ten seconds.'),
		...SESSION_REFUSALS,
		503: errorRefusal(
			503,
			['TRANSPORT_DISABLED', 'FEATURE_DISABLED', 'INTEGRATION_UNAVAILABLE'],
			'The listener or the feature is off, or Dataview is missing or still reading the vault.',
		),
		500: errorRefusal(500, ['INTERNAL_ERROR'], 'A fault on this side.'),
	},
});

export function registerDataview(mount: RouteMount, services: ResolvedAppServices): void {
	const middleware = guardFor(mount.chain, deadlineRequirement('search:read'), mount.journal, mount.environment, 'query_dataview');
	const takeTurn = createTurns();
	const missing: MissingNotes = { notes: new Map(), sinceMs: 0 };
	mount.app.openapi({ ...dataviewRoute, middleware }, async (c) => {
		const body = c.req.valid('json');
		const { identity, deadlineAtMs, envelope } = c.get('caller');
		const { dataview } = services;
		if (dataview === null) {
			throw new ApiError('INTERNAL_ERROR', 'No Dataview plugin is composed into this app.', { retryable: false });
		}
		requireAcceptableByteBudget(body.max_response_bytes);
		const { pause } = requireSearchRuntime(services.search);
		const admission = await admitVaultRead(services, identity.credentialId, deadlineAtMs);
		try {
			const answer = await queryDataview(body.query, body.max_results, {
				dataview,
				files: requireVault(services).files,
				gate: { enabled: services.features.enabled(), dependencies: services.features.dependencies() },
				now: () => services.environment.now(),
				deadlineAtMs,
				yieldToEventLoop: () => services.yieldToEventLoop(),
				missing,
				inTurn: async (work) => {
					// While it waits it takes no slot from the searches of others.
					admission.release();
					return takeTurn({ credentialId: identity.credentialId, now: () => services.environment.now(), pause }, work);
				},
			});
			services.sessions?.recordRead(identity.credentialId, null);

			let budget = createBudget(body.max_response_bytes, body.max_results);
			const rows: (typeof answer.rows)[number][] = [];
			const left: OmittedItem[] = [];
			for (const row of answer.rows) {
				const cost = byteCostOf(row);
				const [reason] = blockingReasons(budget, cost);
				if (reason !== undefined) {
					// Only the first: skipping one row and going on would break the order.
					// Cut, because a group can be named by a whole paragraph.
					left.push(omitted((typeof row[0] === 'string' ? row[0] : JSON.stringify(row[0])).slice(0, 300), reason));
					break;
				}
				budget = spend(budget, cost);
				rows.push(row);
			}
			const { notes, behind, revision, unknown } = answer;
			const warnings: string[] = [];
			if (behind > 0) {
				warnings.push(`Dataview has not read the newest text of ${String(behind)} of ${String(notes)} notes yet, so rows about them can be old or missing.`);
			}
			if (unknown.length > 0) {
				const names = unknown.slice(0, 3).map((name) => `"${name.slice(0, 100)}"`).join(', ');
				warnings.push(`No note is named ${names} or lies in such a folder. Check the name before you report that there is nothing.`);
			}
			if (rows.length === 0 && left[0]?.reason === 'max_bytes') {
				// Otherwise an agent asks again with a larger limit, up to the largest, and never gets a row.
				const cost = byteCostOf(answer.rows[0]);
				const raise = cost < LIMITS.max_bytes_per_response ? 'Raise max_response_bytes, or ask' : 'No limit is large enough. Ask';
				warnings.push(`The first row alone takes ${String(cost)} bytes. ${raise} for less in each row, such as length(rows) instead of rows, or start with TASK to get tasks as rows.`);
			}
			return c.json(
				chargeEnvelope({
					ok: true as const,
					data: { columns: answer.columns, rows },
					meta: {
						...buildContentMeta({ ...envelope, warnings }, { report: budgetReport(budget), omitted: left }),
						search: {
							requested_mode: 'dataview' as const,
							used_mode: 'dataview' as const,
							provider: 'dataview' as const,
							index_revision: revision,
							degraded: false as const,
						},
						index: { notes, behind },
					},
				}),
				200,
			);
		} finally {
			admission.release();
		}
	});
}
