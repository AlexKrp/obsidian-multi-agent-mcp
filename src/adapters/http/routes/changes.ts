/**
 * Plan, apply, and undo a change to one note.
 *
 * The rules live in `src/core/changes/service.ts`. A route here only turns a request into a call and a
 * result into the envelope. See docs/internal/write-model.md.
 */

import { createRoute, z } from '@hono/zod-openapi';

import { budgetReport, createBudget, requireAcceptableByteBudget } from '../../../core/budget.js';
import { scopeExtension, type Scope } from '../../../core/auth/scopes.js';
import type { ChangeRecord } from '../../../core/changes/history.js';
import { ANY_REVISION, MAX_PLANS_PER_SESSION, type ChangeCaller, type ChangeResult, type ChangeService, type PlanRequest } from '../../../core/changes/service.js';
import { checkAll } from '../../../core/checks.js';
import { success, successContent } from '../../../core/envelope.js';
import { MAX_BYTES_PER_RESPONSE, MAX_CHANGE_BODY_BYTES } from '../../../core/limits.js';
import { ApiError } from '../../../errors.js';
import type { ResolvedAppServices } from '../app.js';
import type { CallerState } from '../middleware.js';
import { contentEnvelope, errorRefusal, jsonBody, readonlyArray, successEnvelope, SESSION_REFUSALS } from '../schema.js';
import { actorOf, guardFor, routeRequirement, type RouteContext, type RouteMount } from './mount.js';
import { notePropertySchema, offer, partOmitted, resolveNotePath } from './note-read.js';
import { admitVaultRead } from './search-runtime.js';

const contentField = z.string().openapi({
	description:
		'Markdown text. Its line endings are changed to the ones the note uses, and one final line break is ' +
		'ignored. Start it with a blank line to begin a new paragraph.',
}).openapi('MarkdownText');

const headingField = z
	.array(z.string().min(1))
	.min(1)
	.max(6)
	.openapi({
		description:
			'The heading, without its hashes, compared exactly. When several headings have that text, put the ' +
			'headings above it first: ["Project A", "Tasks"].',
		example: ['Project A', 'Tasks'],
	})
	.openapi('HeadingPath');

/** A bound on the work of one call. */
const MAX_EDITS = 20;

// Strict objects: a misspelt field is refused, because an ignored one would change the wrong place.
const createOperations = [
	z
		.strictObject({ type: z.literal('create_file'), content: z.string() })
		.openapi('CreateFile', { description: 'Create a note, and its folders. The path must be free.' }),
	z
		.strictObject({
			type: z.literal('create_from_template'),
			template: z.string().min(1).openapi({
				description: "Vault-relative path of a note in the user's templates folder.",
				example: 'Templates/Meeting.md',
			}),
			answers: z.record(z.string(), z.string()).optional().openapi({
				description:
					'Answers to what the template asks, by question. Leave it out at first: a refusal lists every question ' +
					'and its choices. Then answer them all in one call.',
				example: { 'Choose domain': 'testing' },
			}),
		})
		.openapi('CreateFromTemplate', {
			description:
				'Create a note from a Templater template, which runs at once. plan_changes shows what it made. Needs the ' +
				'"templates" feature.',
		}),
] as const;

/** The operations that change text or properties, one by one or several in an `edit_note`. */
const noteEdits = [
	z
		.strictObject({ type: z.literal('append_to_section'), heading: headingField.optional(), content: contentField })
		.openapi('AppendToSection', {
			description:
				"Add lines after the last line of a heading's own text, before its first subheading. Without a " +
				'heading, add them at the end of the note.',
		}),
	z
		.strictObject({ type: z.literal('replace_section'), heading: headingField, content: contentField })
		.openapi('ReplaceSection', { description: 'Replace everything under a heading, subheadings included. The heading stays.' }),
	z
		.strictObject({ type: z.literal('insert_before'), heading: headingField, content: contentField })
		.openapi('InsertBefore', { description: 'Add lines above a heading. A blank line there stays.' }),
	z
		.strictObject({ type: z.literal('insert_after'), heading: headingField, content: contentField })
		.openapi('InsertAfter', { description: 'Add lines after a whole section, subheadings included.' }),
	z
		.strictObject({
			type: z.literal('replace_text'),
			find: z.string().min(1).openapi({ description: 'Exact text, not a pattern. Letter case counts.' }),
			replace: z.string(),
			expected_count: z.number().int().min(1).openapi({
				description: 'How many times the text occurs in the note. Every one is replaced; any other count is refused.',
			}),
		})
		.openapi('ReplaceText', { description: 'Replace exact text, anywhere in the note.' }),
	z
		.strictObject({
			type: z.literal('set_properties'),
			properties: z.record(z.string().min(1), notePropertySchema).refine((given) => Object.keys(given).length > 0),
		})
		.openapi('SetProperties', { description: 'Add or replace properties. The ones not named stay as they are.' }),
	z
		.strictObject({ type: z.literal('remove_properties'), names: z.array(z.string().min(1)).min(1) })
		.openapi('RemoveProperties', { description: 'Remove properties by name.' }),
] as const;

/** Everything but replacing a whole note and deleting one, which an agent should look at before doing. */
const oneStepOperations = [
	...createOperations,
	...noteEdits,
	z
		.strictObject({ type: z.literal('move_file'), to_path: z.string().min(1) })
		.openapi('MoveFile', { description: 'Move or rename a note. Links to it in other notes are not rewritten.' }),
	z
		.strictObject({
			type: z.literal('edit_note'),
			edits: z.array(z.discriminatedUnion('type', noteEdits).openapi('NoteEdit')).min(1).max(MAX_EDITS),
		})
		.openapi('EditNote', { description: 'Several edits to this note, in order, each on the result of the one before. All or none are made.' }),
] as const;

const operationSchema = z
	.discriminatedUnion('type', [
		...oneStepOperations,
		z
			.strictObject({ type: z.literal('replace_file'), content: z.string() })
			.openapi('ReplaceFile', { description: 'Replace the whole note, properties included.' }),
		z
			.strictObject({ type: z.literal('delete_file') })
			.openapi('DeleteFile', { description: 'Move a note to the trash. Needs the "delete" feature too.' }),
	])
	.openapi('ChangeOperation');

const oneStepOperationSchema = z.discriminatedUnion('type', oneStepOperations).openapi('OneStepOperation');

/** About 1,000 tokens: enough to see where an edit lands. */
const PLAN_MAX_BYTES = 4_000;

const planRequestSchema = z
	.strictObject({
		path: z.string().min(1).openapi({ description: 'Vault-relative path of the note, ending in .md.' }),
		expected_revision: z
			.string()
			.min(1)
			.nullable()
			.openapi({
				description:
					'The revision you read, from read_note or read_revision. Null means the note must not exist, ' +
					'which only create_file and create_from_template take. "any" is for change_note, with append_to_section or ' +
					'with replace_text and expected_count 1: it changes the note as it is now, without reading it first.',
			}),
		operation: operationSchema,
		max_response_bytes: z.number().int().min(1).optional().default(PLAN_MAX_BYTES).openapi({
			description:
				`The longest diff to show, in bytes. A longer one is left out, and the plan is just as good. Default ` +
				`${String(PLAN_MAX_BYTES)}, maximum ${String(MAX_BYTES_PER_RESPONSE)}.`,
		}),
	})
	.openapi('PlanChangesRequest');

const changeRequestSchema = planRequestSchema
	.pick({ path: true, expected_revision: true })
	.extend({ operation: oneStepOperationSchema })
	.openapi('ChangeNoteRequest');

const revisionOrNull = z.string().nullable();

const planSchema = z
	.object({
		change_id: z.string().openapi({ description: 'Names this change from now on: to apply it, and later to undo it.' }),
		expires_at: z.string().openapi({ description: 'ISO 8601. After this, plan again.' }),
		operation: z.string(),
		path: z.string(),
		to_path: z.string().nullable().openapi({ description: 'Where a move puts the note. Null for everything else.' }),
		previous_revision: revisionOrNull.openapi({ description: 'Null when the note does not exist yet.' }),
		new_revision: revisionOrNull.openapi({ description: 'Null when the change removes the note.' }),
		diff: z.string().nullable().openapi({
			description:
				'Unified diff hunks. Empty for a move. Null for create_file and delete_file, whose text you have or can read. ' +
				'Null too when it did not fit, and then meta.omitted says so.',
		}),
		additions: z.number().int().nonnegative(),
		deletions: z.number().int().nonnegative(),
		required_scopes: readonlyArray(z.string()).openapi({ description: 'What apply_changes will need.' }),
	})
	.openapi('ChangePlan');

const keyField = z
	.string()
	.min(1)
	.max(200)
	.openapi({
		description:
			'Any unique text you choose for this one change. Send the same key again after a lost answer: you get ' +
			'the first answer, and nothing is changed twice.',
	});

const changeIdField = z.string().min(1).max(100);

const applyRequestSchema = z
	.strictObject({ change_id: changeIdField.openapi({ description: 'From plan_changes.' }), idempotency_key: keyField })
	.openapi('ApplyChangesRequest');

const undoRequestSchema = z
	.strictObject({ change_id: changeIdField.openapi({ description: 'The applied change to undo.' }), idempotency_key: keyField })
	.openapi('UndoChangesRequest');

const appliedSchema = z
	.object({
		change_id: z.string().openapi({ description: 'Pass it to undo_changes to undo this.' }),
		operation: z.string().openapi({ description: 'The operation, or "undo".' }),
		path: z.string(),
		to_path: z.string().nullable(),
		previous_revision: revisionOrNull,
		new_revision: revisionOrNull.openapi({
			description:
				'The expected_revision for your next change to this note. Null after a change with "any": you have not seen ' +
				'the rest of the note. Add or correct exact text with "any" again, and read the note before any other change.',
		}),
		applied_at: z.string(),
		undoes: z.string().nullable().openapi({ description: 'The change this one undid, or null.' }),
	})
	.openapi('AppliedChange');

const REFUSALS = {
	413: errorRefusal(413, ['FILE_TOO_LARGE', 'RESULT_LIMIT_EXCEEDED'], 'A body or a response budget over its published limit.'),
	415: errorRefusal(415, ['UNSUPPORTED_MEDIA_TYPE'], 'A Content-Type other than application/json.'),
	429: errorRefusal(429, ['RATE_LIMITED'], 'The read budget, the in-flight cap, or other changes still being written.'),
	...SESSION_REFUSALS,
	503: errorRefusal(
		503,
		['TRANSPORT_DISABLED', 'FEATURE_DISABLED', 'JOURNAL_UNAVAILABLE', 'INTEGRATION_UNAVAILABLE'],
		'The listener, the feature, or the plugin it needs is off, or changes cannot be recorded, so none are made.',
	),
	500: errorRefusal(500, ['INTERNAL_ERROR'], 'A fault on this side.'),
};

export const planRoute = createRoute({
	method: 'post',
	path: '/v1/changes/plan',
	operationId: 'plan_changes',
	tags: ['changes'],
	summary: 'Work out one change to one note, and show it as a diff.',
	description:
		'Changes nothing, so it needs only read scope. The answer names the change, shows what it would do, and ' +
		`gives the revision the note would have. Plans last ten minutes, and a session keeps at most ${String(MAX_PLANS_PER_SESSION)}.`,
	...scopeExtension('vault:read'),
	request: { body: { required: true, content: { 'application/json': { schema: planRequestSchema } } } },
	responses: {
		200: { description: 'The plan.', ...jsonBody(contentEnvelope(planSchema, 'PlanChangesResponse')) },
		400: errorRefusal(400, ['INVALID_ARGUMENT', 'INVALID_PATH'], 'The operation does not fit this note, or a bad path.'),
		404: errorRefusal(404, ['NOTE_NOT_FOUND'], 'The vault holds no note at that path.'),
		409: errorRefusal(409, ['REVISION_CONFLICT'], 'The note is not at the revision you read, or the new path is taken.'),
		...REFUSALS,
	},
});

export const changeRoute = createRoute({
	method: 'post',
	path: '/v1/changes',
	operationId: 'change_note',
	tags: ['changes'],
	summary: 'Make one change to one note, in one step.',
	description:
		'Plan and apply in one call, with the same checks, history, and undo. For a whole new text or a delete, ' +
		'use plan_changes and apply_changes. After a lost answer send the same request again: the session that ' +
		'made the change gets the first answer, and nothing is changed twice.',
	...scopeExtension('vault:update'),
	request: { body: { required: true, content: { 'application/json': { schema: changeRequestSchema } } } },
	responses: {
		200: { description: 'The change, as recorded.', ...jsonBody(successEnvelope(appliedSchema, 'ChangeNoteResponse')) },
		400: errorRefusal(400, ['INVALID_ARGUMENT', 'INVALID_PATH'], 'The operation does not fit this note, or a bad path.'),
		404: errorRefusal(404, ['NOTE_NOT_FOUND'], 'The vault holds no note at that path.'),
		409: errorRefusal(409, ['REVISION_CONFLICT'], 'The note is not at the revision you read, or the new path is taken.'),
		...REFUSALS,
	},
});

export const applyRoute = createRoute({
	method: 'post',
	path: '/v1/changes/apply',
	operationId: 'apply_changes',
	tags: ['changes'],
	summary: 'Apply a planned change.',
	description:
		'Applied only if the note is still at the revision it was planned on. After REVISION_CONFLICT, read the ' +
		'note, plan again, and retry at most twice. A refused attempt does not use up the idempotency key.',
	...scopeExtension('vault:update'),
	request: { body: { required: true, content: { 'application/json': { schema: applyRequestSchema } } } },
	responses: {
		200: { description: 'The change, as recorded.', ...jsonBody(successEnvelope(appliedSchema, 'ApplyChangesResponse')) },
		400: errorRefusal(400, ['INVALID_ARGUMENT'], 'A malformed request, or a key already used for another change.'),
		404: errorRefusal(404, ['NOTE_NOT_FOUND'], 'The note is gone.'),
		409: errorRefusal(409, ['REVISION_CONFLICT', 'PLAN_EXPIRED'], 'The note changed since the plan, or the plan is gone.'),
		...REFUSALS,
	},
});

export const undoRoute = createRoute({
	method: 'post',
	path: '/v1/changes/undo',
	operationId: 'undo_changes',
	tags: ['changes'],
	summary: 'Undo an applied change.',
	description:
		'Puts the note back as it was before that change, also after a restart. It is refused with ' +
		'REVISION_CONFLICT if anything changed the note since. An undo is a change itself, so it can be undone. ' +
		'Undoing create_file removes the note, so it needs the "delete" feature and vault:delete.',
	...scopeExtension('vault:update'),
	request: { body: { required: true, content: { 'application/json': { schema: undoRequestSchema } } } },
	responses: {
		200: { description: 'The undo, as recorded.', ...jsonBody(successEnvelope(appliedSchema, 'UndoChangesResponse')) },
		400: errorRefusal(400, ['INVALID_ARGUMENT'], 'No such applied change, or a key already used for another change.'),
		404: errorRefusal(404, ['NOTE_NOT_FOUND'], 'The note is gone.'),
		409: errorRefusal(409, ['REVISION_CONFLICT'], 'The note changed since.'),
		...REFUSALS,
	},
});

const linksWarning = (linkedFrom: number): readonly string[] =>
	linkedFrom === 0 ? [] : [`${String(linkedFrom)} note(s) link to this one. Their links are not rewritten and may stop resolving.`];

const UNREAD =
	'Saved as sent, so there is no need to read it back. new_revision is null because you have not seen the whole note. ' +
	'Adding text, or correcting exact text, can use "any" again. Anything else needs a read first.';

const REPLAYED = 'This was already done, so this is the first answer again. Nothing was changed now.';

function requireChanges(services: ResolvedAppServices): ChangeService {
	if (services.changes === null) {
		throw new ApiError('INTERNAL_ERROR', 'No change service is composed into this app.', { retryable: false });
	}
	return services.changes;
}

function callerOf(state: CallerState, request: Request, services: ResolvedAppServices): ChangeCaller {
	return {
		actor: actorOf(state.identity, request),
		scopes: state.identity.scopes,
		limit: state.identity.limit,
		gate: { enabled: services.features.enabled(), dependencies: services.features.dependencies() },
		requestId: state.requestId,
		deadlineAtMs: state.deadlineAtMs,
	};
}

function wireOf(record: ChangeRecord) {
	return {
		change_id: record.change,
		operation: record.operation,
		path: record.path,
		to_path: record.to,
		previous_revision: record.before,
		new_revision: record.after,
		applied_at: new Date(record.at).toISOString(),
		undoes: record.undoes,
	};
}

export function registerChanges(mount: RouteMount, services: ResolvedAppServices): void {
	const guard = (scope: Scope, operationId: string) =>
		guardFor(
			mount.chain,
			{ ...routeRequirement(scope), maxBodyBytes: MAX_CHANGE_BODY_BYTES },
			mount.journal,
			mount.environment,
			operationId,
		);
	const admitted = async <T>(c: RouteContext, work: (caller: ChangeCaller) => Promise<T>): Promise<T> => {
		const state = c.get('caller');
		const admission = await admitVaultRead(services, state.identity.credentialId, state.deadlineAtMs);
		try {
			return await work(callerOf(state, c.req.raw, services));
		} finally {
			admission.release();
		}
	};
	const settled = (c: RouteContext, { record, replayed }: ChangeResult, warnings: readonly string[] = [], unread = false) => {
		const { envelope, identity } = c.get('caller');
		if (!replayed) {
			services.sessions?.recordWrite(identity.credentialId, record.to ?? record.path);
		}
		return success({ ...wireOf(record), ...(unread ? { new_revision: null } : {}) }, { ...envelope, warnings: [...(replayed ? [REPLAYED] : warnings), ...(unread ? [UNREAD] : [])] });
	};

	const requested = (
		{ path, expected_revision, operation }: Pick<z.output<typeof planRequestSchema>, 'path' | 'expected_revision' | 'operation'>,
	): PlanRequest => {
		const at = (each: string, field: string): string => resolveNotePath(each, services.pathNormaliser, field);
		return {
			expectedRevision: expected_revision,
			...checkAll({
				path: () => at(path, 'path'),
				operation: () =>
					operation.type === 'move_file'
						? { ...operation, to_path: at(operation.to_path, 'operation.to_path') }
						: operation.type === 'create_from_template'
							? { ...operation, template: at(operation.template, 'operation.template') }
							: operation,
			}),
		};
	};

	mount.app.openapi({ ...planRoute, middleware: guard('vault:read', 'plan_changes') }, async (c) => {
		const body = c.req.valid('json');
		const { request } = checkAll({
			max_response_bytes: () => requireAcceptableByteBudget(body.max_response_bytes),
			request: () => requested(body),
		});
		const plan = await admitted(c, (caller) => requireChanges(services).plan(request, caller));
		const { envelope, identity } = c.get('caller');
		services.sessions?.recordRead(identity.credentialId, plan.path);
		// The agent sent the text of a new note, and can still read one it is about to delete.
		const told = plan.operation === 'create_file' || plan.operation === 'delete_file';
		const diff = offer(createBudget(body.max_response_bytes, 1), told ? null : plan.diff.text);
		return c.json(
			successContent(
				{
					change_id: plan.change,
					expires_at: new Date(plan.expiresAt).toISOString(),
					operation: plan.operation,
					path: plan.path,
					to_path: plan.to,
					previous_revision: plan.before,
					new_revision: plan.after,
					diff: diff.taken && !told ? plan.diff.text : null,
					additions: plan.diff.additions,
					deletions: plan.diff.deletions,
					required_scopes: plan.scopes,
				},
				{
					...envelope,
					warnings: [
						...linksWarning(plan.linkedFrom),
						...(diff.taken ? [] : ['The plan is good: only its diff was too long to show. Apply it, or plan again with a larger max_response_bytes to see it.']),
					],
				},
				{
					report: budgetReport(diff.budget),
					omitted: diff.taken ? [] : [partOmitted(plan.path, 'diff', 'max_bytes')],
				},
			),
			200,
		);
	});

	mount.app.openapi({ ...changeRoute, middleware: guard('vault:read', 'change_note') }, async (c) => {
		const body = c.req.valid('json');
		const result = await admitted(c, (caller) => requireChanges(services).change(requested(body), caller));
		// Handing out the revision of a text the agent never read would let it replace that text.
		return c.json(settled(c, result, linksWarning(result.linkedFrom), body.expected_revision === ANY_REVISION), 200);
	});

	mount.app.openapi({ ...applyRoute, middleware: guard('vault:update', 'apply_changes') }, async (c) => {
		const { change_id, idempotency_key } = c.req.valid('json');
		const result = await admitted(c, (caller) => requireChanges(services).apply(change_id, idempotency_key, caller));
		return c.json(settled(c, result), 200);
	});

	mount.app.openapi({ ...undoRoute, middleware: guard('vault:update', 'undo_changes') }, async (c) => {
		const { change_id, idempotency_key } = c.req.valid('json');
		const result = await admitted(c, (caller) => requireChanges(services).undo(change_id, idempotency_key, caller));
		return c.json(settled(c, result), 200);
	});
}
