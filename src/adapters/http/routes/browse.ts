/**
 * Looking around: folders, tags, properties, the daily note, and what is open.
 *
 * The rules live in `src/core/vault/browse.ts`. A route here only turns a request into a call and a
 * result into the envelope.
 */

import { createRoute, z } from '@hono/zod-openapi';

import { scopeExtension } from '../../../core/auth/scopes.js';
import { budgetReport, omitted, requireAcceptableByteBudget } from '../../../core/budget.js';
import { success, successContent } from '../../../core/envelope.js';
import { pageOf } from '../../../core/search/scan.js';
import { countLabels, dailyNote, folderEntries, openNotes, showNote } from '../../../core/vault/browse.js';
import type { AppPort, CachedStructure } from '../../../core/vault/ports.js';
import { ApiError } from '../../../errors.js';
import { requireVault, type ResolvedAppServices } from '../app.js';
import { maxBytesQueryField, requestDeadlineMsHeader } from '../budget.js';
import { REQUEST_DEADLINE_MS_HEADER } from '../middleware.js';
import { contentEnvelope, errorRefusal, jsonBody, readonlyArray, SESSION_REFUSALS, successEnvelope } from '../schema.js';
import { cursorField } from '../search-schema.js';
import { deadlineRequirement, guardFor, routeRequirement, type RouteContext, type RouteMount } from './mount.js';
import { noteNotFound, resolveNotePath } from './note-read.js';
import { admitVaultRead, type SearchAdmission } from './search-runtime.js';

const pageFields = {
	max_response_bytes: maxBytesQueryField,
	max_results: z.coerce.number().int().min(1).optional().default(100).openapi({
		description: 'Most entries one page may hold. The rest follow with meta.next_cursor.',
	}),
	cursor: cursorField,
};

const REFUSALS = {
	429: errorRefusal(429, ['RATE_LIMITED'], 'The in-flight cap refused on arrival.'),
	...SESSION_REFUSALS,
	500: errorRefusal(500, ['INTERNAL_ERROR'], 'A fault on this side.'),
};
const LISTENER_OFF = errorRefusal(503, ['TRANSPORT_DISABLED'], 'The listener is switched off.');
const FEATURE_OFF = errorRefusal(503, ['TRANSPORT_DISABLED', 'FEATURE_DISABLED'], 'The listener or the feature is switched off.');
const BAD_PAGE = errorRefusal(400, ['INVALID_ARGUMENT'], 'A bad limit, or a cursor from another question or an older vault state.');
const TOO_MUCH = errorRefusal(413, ['RESULT_LIMIT_EXCEEDED'], 'A budget above the published ceiling.');

const folderEntrySchema = z
	.object({
		kind: z.enum(['folder', 'file']),
		path: z.string(),
		name: z.string(),
		notes: z.number().int().nonnegative().optional().openapi({
			description: 'For a folder: how many notes it holds, subfolders included.',
		}),
		size: z.number().int().nonnegative().optional().openapi({ description: 'For a file: bytes on disk.' }),
		updated_at: z.string().optional().openapi({ description: 'For a file: when it last changed, UTC ISO 8601.' }),
	})
	.openapi('FolderEntry');

export const folderRoute = createRoute({
	method: 'get',
	path: '/v1/folder',
	operationId: 'list_folder',
	tags: ['browse'],
	summary: 'List what is directly inside one folder.',
	description:
		'Folders first, then files, each by name. Files that are not notes are listed too. Hidden folders, such ' +
		'as the one with the settings, are not part of the vault and are never listed.',
	...scopeExtension('vault:read'),
	request: {
		query: z
			.object({
				path: z.string().optional().default('').openapi({
					description: 'The folder, as a vault-relative path. Leave it out for the top of the vault.',
					example: 'Projects',
				}),
				...pageFields,
			})
			.openapi('FolderQuery'),
	},
	responses: {
		200: {
			description: 'One page of the folder.',
			...jsonBody(contentEnvelope(z.object({ path: z.string(), entries: readonlyArray(folderEntrySchema) }), 'FolderResponse')),
		},
		400: errorRefusal(400, ['INVALID_PATH', 'INVALID_ARGUMENT'], 'A bad path or limit, or a cursor that no longer fits.'),
		404: errorRefusal(404, ['NOTE_NOT_FOUND'], 'The vault holds no folder at that path.'),
		413: TOO_MUCH,
		...REFUSALS,
		503: LISTENER_OFF,
	},
});

const labelsResponse = (name: string) => ({
	200: {
		description: 'One page, most used first.',
		...jsonBody(
			contentEnvelope(
				z.object({
					results: readonlyArray(
						z
							.object({
								name: z.string(),
								notes: z.number().int().positive().openapi({ description: 'How many notes have it.' }),
							})
							.openapi('LabelCount'),
					),
				}),
				name,
			),
		),
	},
	400: BAD_PAGE,
	413: TOO_MUCH,
	...REFUSALS,
	503: LISTENER_OFF,
});

const labelsRequest = {
	query: z.object(pageFields).openapi('LabelQuery'),
	headers: z.object({ [REQUEST_DEADLINE_MS_HEADER]: requestDeadlineMsHeader.optional() }),
};

export const tagsRoute = createRoute({
	method: 'get',
	path: '/v1/tags',
	operationId: 'list_tags',
	tags: ['browse'],
	summary: 'List the tags in use, with how many notes have each.',
	description:
		'Tags in the text and in the properties. Each spelling is counted on its own, and a nested tag counts ' +
		'only for itself: #project/web is not added to #project. Served from the index, so no file is read.',
	...scopeExtension('metadata:read'),
	request: labelsRequest,
	responses: labelsResponse('TagsResponse'),
});

export const propertiesRoute = createRoute({
	method: 'get',
	path: '/v1/properties',
	operationId: 'list_properties',
	tags: ['browse'],
	summary: 'List the property names in use, with how many notes have each.',
	description: 'Names only, each spelling on its own. Served from the index, so no file is read.',
	...scopeExtension('metadata:read'),
	request: labelsRequest,
	responses: labelsResponse('PropertyNamesResponse'),
});

const dailyNoteSchema = z
	.object({
		date: z.string().openapi({ description: 'The day, as YYYY-MM-DD.' }),
		path: z.string().openapi({ description: 'Where the note for that day is, or would be.' }),
		exists: z.boolean(),
		template_path: z.string().nullable().openapi({
			description: 'The template Obsidian is set to use for a new daily note, or null.',
		}),
	})
	.openapi('DailyNote');

export const dailyNoteRoute = createRoute({
	method: 'get',
	path: '/v1/daily-note',
	operationId: 'find_daily_note',
	tags: ['browse'],
	summary: 'Say where the daily note for a day is, and whether it exists.',
	description:
		'From the settings of the core "Daily notes" plugin. It creates nothing: a missing note is created with ' +
		'create_file, like any other.',
	...scopeExtension('vault:read'),
	request: {
		query: z
			.object({
				date: z
					.string()
					.regex(/^\d{4}-\d{2}-\d{2}$/)
					.optional()
					.openapi({ description: "YYYY-MM-DD. Leave it out for today, by the user's own clock.", example: '2026-12-24' }),
			})
			.openapi('DailyNoteQuery'),
	},
	responses: {
		200: { description: 'Where it is.', ...jsonBody(successEnvelope(dailyNoteSchema, 'DailyNoteResponse')) },
		400: errorRefusal(400, ['INVALID_ARGUMENT', 'INVALID_PATH'], 'No such day, or a daily note folder this API does not reach.'),
		...REFUSALS,
		503: errorRefusal(503, ['TRANSPORT_DISABLED', 'INTEGRATION_UNAVAILABLE'], 'The listener or the core Daily notes plugin is off.'),
	},
});

export const workspaceRoute = createRoute({
	method: 'get',
	path: '/v1/workspace',
	operationId: 'read_workspace',
	tags: ['browse'],
	summary: 'Say which note the user is looking at, and what else is open.',
	description: 'Paths only. Needs the "workspace" feature.',
	...scopeExtension('vault:read'),
	responses: {
		200: {
			description: 'What is open.',
			...jsonBody(
				successEnvelope(
					z
						.object({
							active: z.string().nullable().openapi({ description: 'The file in front, or null.' }),
							open: readonlyArray(z.string()).openapi({ description: 'Every file open in a tab, the active one included.' }),
						})
						.openapi('Workspace'),
					'WorkspaceResponse',
				),
			),
		},
		...REFUSALS,
		503: FEATURE_OFF,
	},
});

export const openNoteRoute = createRoute({
	method: 'post',
	path: '/v1/workspace/open',
	operationId: 'open_note',
	tags: ['browse'],
	summary: 'Show one file to the user in Obsidian.',
	description:
		'Goes to the tab that already shows it, or opens a new one. It changes what the user is looking at and ' +
		'where their typing goes, and no file. Needs the "workspace" feature.',
	...scopeExtension('vault:read'),
	request: {
		body: {
			required: true,
			content: {
				'application/json': {
					schema: z
						.object({ path: z.string().min(1).openapi({ description: 'Vault-relative path, with its extension.' }) })
						.openapi('OpenNoteRequest'),
				},
			},
		},
	},
	responses: {
		200: { description: 'It is in front now.', ...jsonBody(successEnvelope(z.object({ path: z.string() }), 'OpenNoteResponse')) },
		400: errorRefusal(400, ['INVALID_PATH', 'INVALID_ARGUMENT'], 'A bad path.'),
		404: errorRefusal(404, ['NOTE_NOT_FOUND'], 'The vault holds no file at that path.'),
		413: errorRefusal(413, ['FILE_TOO_LARGE'], 'A body over the published limit.'),
		415: errorRefusal(415, ['UNSUPPORTED_MEDIA_TYPE'], 'A Content-Type other than application/json.'),
		...REFUSALS,
		503: FEATURE_OFF,
	},
});

function requireApp(services: ResolvedAppServices): AppPort {
	if (services.obsidian === null) {
		throw new ApiError('INTERNAL_ERROR', 'The running app is not composed into this API.', { retryable: false });
	}
	return services.obsidian;
}

export function registerBrowse(mount: RouteMount, services: ResolvedAppServices): void {
	const guard = (requirement: ReturnType<typeof routeRequirement>, operationId: string) =>
		guardFor(mount.chain, requirement, mount.journal, mount.environment, operationId);
	const admitted = async <T>(c: RouteContext, work: (admission: SearchAdmission) => Promise<T> | T): Promise<T> => {
		const { identity, deadlineAtMs } = c.get('caller');
		const admission = await admitVaultRead(services, identity.credentialId, deadlineAtMs);
		try {
			const answer = await work(admission);
			services.sessions?.recordRead(identity.credentialId, null);
			return answer;
		} finally {
			admission.release();
		}
	};
	const gate = () => ({ enabled: services.features.enabled(), dependencies: services.features.dependencies() });
	const vaultRevision = (): number => services.runtime.vaultRevision();

	mount.app.openapi({ ...folderRoute, middleware: guard(routeRequirement('vault:read'), 'list_folder') }, async (c) => {
		const { path: asked, ...page } = c.req.valid('query');
		requireAcceptableByteBudget(page.max_response_bytes);
		const trimmed = asked.replace(/\/$/, '');
		const path = trimmed === '' ? '' : resolveNotePath(trimmed, services.pathNormaliser, 'list_folder');
		const entries = await admitted(c, () => folderEntries(requireApp(services), path));
		const wire = entries.map((entry) =>
			entry.kind === 'folder'
				? entry
				: { kind: entry.kind, path: entry.path, name: entry.name, size: entry.size, updated_at: new Date(entry.mtime).toISOString() },
		);
		const { items, budget, omitted: left, next_cursor } = pageOf(
			wire,
			{
				max_response_bytes: page.max_response_bytes,
				max_results: page.max_results,
				...(page.cursor === undefined ? {} : { cursor: page.cursor }),
				vault_revision: vaultRevision(),
				scope: `list_folder ${path}`,
			},
			(entry) => entry.path,
		);
		return c.json(
			successContent({ path, entries: items }, c.get('caller').envelope, {
				report: budgetReport(budget),
				omitted: left,
				...(next_cursor === undefined ? {} : { next_cursor }),
			}),
			200,
		);
	});

	const labels = async (
		c: RouteContext,
		page: { readonly max_response_bytes: number; readonly max_results: number; readonly cursor?: string | undefined },
		scope: string,
		labelsOf: (cached: CachedStructure) => readonly string[],
	) => {
		requireAcceptableByteBudget(page.max_response_bytes);
		const counts = await admitted(c, (admission) =>
			countLabels(requireVault(services), labelsOf, {
				outOfTime: () => admission.stopReason() === 'deadline',
				yieldToEventLoop: () => services.yieldToEventLoop(),
			}),
		);
		const { items, budget, omitted: left, next_cursor } = pageOf(
			counts.labels,
			{
				max_response_bytes: page.max_response_bytes,
				max_results: page.max_results,
				...(page.cursor === undefined ? {} : { cursor: page.cursor }),
				vault_revision: vaultRevision(),
				scope,
			},
			({ name }) => name,
		);
		const warnings = [
			...(counts.stoppedAt === null ? [] : ['The deadline came before every note was counted, so counts are too low and names may be missing.']),
			...(counts.unindexed === 0 ? [] : [`${String(counts.unindexed)} note(s) are not indexed by Obsidian yet and are not counted.`]),
		];
		return successContent({ results: items }, { ...c.get('caller').envelope, warnings }, {
			report: budgetReport(budget),
			omitted: [...(counts.stoppedAt === null ? [] : [omitted(counts.stoppedAt, 'deadline')]), ...left],
			...(next_cursor === undefined ? {} : { next_cursor }),
		});
	};

	mount.app.openapi({ ...tagsRoute, middleware: guard(deadlineRequirement('metadata:read'), 'list_tags') }, async (c) =>
		c.json(await labels(c, c.req.valid('query'), 'list_tags', ({ tags }) => tags), 200),
	);
	mount.app.openapi({ ...propertiesRoute, middleware: guard(deadlineRequirement('metadata:read'), 'list_properties') }, async (c) =>
		c.json(await labels(c, c.req.valid('query'), 'list_properties', ({ properties }) => Object.keys(properties)), 200),
	);

	mount.app.openapi({ ...dailyNoteRoute, middleware: guard(routeRequirement('vault:read'), 'find_daily_note') }, async (c) => {
		const { date } = c.req.valid('query');
		const found = await admitted(c, async () => {
			const day = dailyNote(requireApp(services), date ?? null);
			// The folder and the pattern are the user's own text, so the path is checked like any other.
			const path = resolveNotePath(day.path, services.pathNormaliser, 'find_daily_note');
			return { date: day.date, path, exists: (await requireVault(services).files.getFile(path)) !== null, template_path: day.template };
		});
		return c.json(success(found, c.get('caller').envelope), 200);
	});

	mount.app.openapi({ ...workspaceRoute, middleware: guard(routeRequirement('vault:read'), 'read_workspace') }, async (c) => {
		const { active, open } = await admitted(c, () => openNotes(requireApp(services), gate()));
		return c.json(success({ active, open }, c.get('caller').envelope), 200);
	});

	mount.app.openapi({ ...openNoteRoute, middleware: guard(routeRequirement('vault:read'), 'open_note') }, async (c) => {
		const path = resolveNotePath(c.req.valid('json').path, services.pathNormaliser, 'open_note');
		if (!(await admitted(c, () => showNote(requireApp(services), path, gate())))) {
			throw noteNotFound(path);
		}
		return c.json(success({ path }, c.get('caller').envelope), 200);
	});
}
