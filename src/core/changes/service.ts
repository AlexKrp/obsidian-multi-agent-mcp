/**
 * Plan, apply, and undo.
 *
 * Every change, an undo included, is the same thing underneath: one note goes from a known revision to a
 * known revision. The order for each is fixed: check the note, store the intent, change the note, store
 * the result. If the intent cannot be stored, the note is not touched.
 */

import { createHash } from 'node:crypto';

import { ApiError } from '../../errors.js';
import type { Scope } from '../auth/scopes.js';
import { requireFolder, requireScopes, type SessionLimit } from '../auth/session-limit.js';
import { checkAll } from '../checks.js';
import { requireFeature, type GateContext } from '../features/gate.js';
import type { JournalActor } from '../journal.js';
import { isInside, noteNotFound, PATH_RECOVERY_ACTION } from '../vault/paths.js';
import type { TemplatePort, VaultReader, VaultWriter } from '../vault/ports.js';
import { revisionOf } from '../vault/revision.js';
import { settle, type ChangeHistory, type ChangeIntent, type ChangeRecord } from './history.js';
import {
	diffOf,
	editNote,
	inLinesOf,
	invalidOperation,
	OPERATION_SCOPES,
	scopesOf,
	withoutBom,
	type NoteDiff,
	type Operation,
	type OperationType,
} from './operations.js';

export const PLAN_LIFETIME_MS = 10 * 60 * 1000;
/** Per session, so one agent cannot push out another's plans. */
export const MAX_PLANS_PER_SESSION = 20;
const BUSY_RETRY_MS = 250;
/** In place of a revision: add or correct text in the note as it is now, whoever changed it last. */
export const ANY_REVISION = 'any';
/** How often such a change is tried again after somebody else changed the note in that instant. */
const MAX_ANY_ATTEMPTS = 3;

/** Whether an operation cannot remove text its agent does not know: it only adds, or names the one text it replaces. */
const takesAnyRevision = (operation: Operation): boolean =>
	operation.type === 'append_to_section' || (operation.type === 'replace_text' && operation.expected_count === 1);

export interface ChangeCaller {
	readonly actor: JournalActor;
	readonly scopes: readonly Scope[];
	readonly limit: SessionLimit | null;
	readonly gate: GateContext;
	readonly requestId: string;
	readonly deadlineAtMs: number;
}

export interface PlanRequest {
	readonly path: string;
	/** The revision the agent read, null when the note must not exist yet, or `ANY_REVISION`. */
	readonly expectedRevision: string | null;
	readonly operation: Operation;
}

/** One note going from one state to another. A null text means there is no note on that side. */
interface Effect {
	readonly path: string;
	readonly to: string | null;
	readonly before: string | null;
	readonly after: string | null;
	readonly newText: string | null;
}

export interface ChangePlan extends Effect {
	readonly change: string;
	readonly operation: OperationType;
	readonly expiresAt: number;
	readonly diff: NoteDiff;
	readonly scopes: readonly Scope[];
	/** Notes that link to a note being moved. Their links are not rewritten. */
	readonly linkedFrom: number;
	/** The role credential that planned it. Any session of that role may apply it. */
	readonly owner: string;
	readonly session: string;
}

export interface ChangeResult {
	readonly record: ChangeRecord;
	/** True when this was already done, so nothing was changed by this call. */
	readonly replayed: boolean;
}

export interface ChangeDependencies {
	readonly files: VaultReader;
	readonly writer: VaultWriter;
	readonly history: ChangeHistory;
	readonly now: () => number;
	readonly newId: () => string;
	/** How many notes link to this path, from the link index. */
	readonly linkedFrom: (path: string) => Promise<number>;
	/** Absent means `create_from_template` cannot be served. */
	readonly templates?: TemplatePort;
}

const ownerOf = (actor: JournalActor): string => actor.parentId ?? actor.actorId;

export class ChangeService {
	private readonly plans = new Map<string, ChangePlan>();
	private queue: Promise<unknown> = Promise.resolve();
	private stopped = false;

	constructor(private readonly deps: ChangeDependencies) {}

	/** Start nothing more, and say when the change in progress is done. A reloaded plugin must not open the history before. */
	stop(): Promise<unknown> {
		this.stopped = true;
		return this.queue;
	}

	problem(): string | null {
		return this.deps.history.problem();
	}

	async plan(request: PlanRequest, caller: ChangeCaller): Promise<ChangePlan> {
		const { operation } = request;
		if (request.expectedRevision === ANY_REVISION) {
			throw invalidOperation('A plan is made for one exact revision. Use change_note for "any".', { field: 'expected_revision' });
		}
		const { effect, diff } = await this.prepare(request, caller);

		const now = this.deps.now();
		const session = caller.actor.actorId;
		for (const plan of [...this.plans.values()]) {
			if (plan.expiresAt <= now) {
				this.plans.delete(plan.change);
			}
		}
		const mine = [...this.plans.values()].filter((plan) => plan.session === session);
		if (mine[0] !== undefined && mine.length >= MAX_PLANS_PER_SESSION) {
			this.plans.delete(mine[0].change);
		}
		const plan: ChangePlan = Object.freeze({
			...effect,
			change: this.deps.newId(),
			operation: operation.type,
			expiresAt: now + PLAN_LIFETIME_MS,
			diff,
			scopes: scopesOf(operation),
			linkedFrom: effect.to === null ? 0 : await this.deps.linkedFrom(effect.path),
			owner: ownerOf(caller.actor),
			session,
		});
		this.plans.set(plan.change, plan);
		return plan;
	}

	/**
	 * Plan and apply in one step.
	 *
	 * The request is its own idempotency key. The same session sending the same operation for the same
	 * revision again is a retry, so it gets the first answer. That is only looked at after the note turned
	 * out to have moved on: a note that is back at that revision may be changed the same way again.
	 */
	async change(request: PlanRequest, caller: ChangeCaller): Promise<ChangeResult & { readonly linkedFrom: number }> {
		try {
			return await this.changeNow(request, caller);
		} catch (error: unknown) {
			throw takesAnyRevision(request.operation) ? offeringAny(error, request.path) : error;
		}
	}

	private async changeNow(request: PlanRequest, caller: ChangeCaller): Promise<ChangeResult & { readonly linkedFrom: number }> {
		const { path, expectedRevision, operation } = request;
		const asked = JSON.stringify([caller.actor.actorId, path, expectedRevision, operation]);
		const key = `request:${createHash('sha256').update(asked).digest('hex')}`;
		requireScopes(scopesOf(operation), caller.scopes, caller.limit);
		if (expectedRevision === ANY_REVISION) {
			return this.changeAsItIs(request, key, caller);
		}
		try {
			const { effect } = await this.prepare(request, caller);
			const linkedFrom = effect.to === null ? 0 : await this.deps.linkedFrom(path);
			const change = this.deps.newId();
			const record = await this.next(caller.deadlineAtMs, () =>
				this.commit(effect, { change, operation: operation.type, actor: caller.actor, key, requestId: caller.requestId, undoes: null }),
			);
			return { record, replayed: false, linkedFrom };
		} catch (error: unknown) {
			if (!(error instanceof ApiError) || (error.code !== 'REVISION_CONFLICT' && error.code !== 'NOTE_NOT_FOUND')) {
				throw error;
			}
			const done = this.earlier(key, path);
			if (done === null) {
				throw error;
			}
			return done;
		}
	}

	/** What this same request already did, unless that was undone. */
	private earlier(key: string, path: string): (ChangeResult & { readonly linkedFrom: number }) | null {
		const first = this.recent(Number.POSITIVE_INFINITY).find(
			({ record }) => record.key === key && (record.outcome === 'applied' || record.outcome === 'unknown'),
		);
		if (first?.record.outcome === 'unknown') {
			throw unconfirmed(path);
		}
		return first === undefined || first.undone ? null : { record: first.record, replayed: true, linkedFrom: 0 };
	}

	/**
	 * Add or correct text in a note the agent has not read. All of it is one turn in the queue, so agents never collide.
	 *
	 * The revision always fits here, so a repeated request could be made twice. A change that could be made again on its
	 * own result gets its first answer. A correction whose text was gone afterwards gets it only while the text is not there.
	 * If it is there again, it may be somebody else's, and it is not known whether this is a retry, so it is refused.
	 */
	private changeAsItIs(request: PlanRequest, key: string, caller: ChangeCaller): Promise<ChangeResult & { readonly linkedFrom: number }> {
		requireFeature('changes', caller.gate);
		const { path, operation } = request;
		const onceKey = `${key}:once`;
		return this.next(caller.deadlineAtMs, async () => {
			const done = this.earlier(key, path);
			if (done !== null) {
				return done;
			}
			const corrected = this.earlier(onceKey, path);
			const about = { operation: operation.type, actor: caller.actor, requestId: caller.requestId, undoes: null };
			for (let attempt = 1; ; attempt += 1) {
				const change = this.deps.newId();
				try {
					const { effect } = await this.prepare(request, caller);
					if (corrected !== null) {
						throw backAgain(path);
					}
					const text = effect.newText ?? '';
					const once = operation.type === 'replace_text' && !text.includes(inLinesOf(text, operation.find));
					const record = await this.commit(effect, { ...about, change, key: once ? onceKey : key });
					return { record, replayed: false, linkedFrom: 0 };
				} catch (error: unknown) {
					const gone = error instanceof ApiError && (error.code === 'NOTE_NOT_FOUND' || error.recovery?.parameters?.['found'] === 0);
					if (corrected !== null && gone) {
						return corrected;
					}
					const conflicted = error instanceof ApiError && error.code === 'REVISION_CONFLICT';
					// The same code says that it is not known what was written, and then the text may be there already.
					const unsure = this.newest((record) => record.change === change)?.outcome === 'unknown';
					if (corrected !== null || !conflicted || unsure || attempt === MAX_ANY_ATTEMPTS) {
						throw error;
					}
				}
			}
		});
	}

	async apply(change: string, key: string, caller: ChangeCaller): Promise<ChangeResult> {
		requireFeature('changes', caller.gate);
		return this.next(caller.deadlineAtMs, async () => {
			const first = this.firstAnswer(key, caller.actor, (record) => record.change === change);
			if (first !== null) {
				return first;
			}
			const plan = this.plans.get(change);
			if (plan === undefined || plan.owner !== ownerOf(caller.actor) || plan.expiresAt <= this.deps.now()) {
				// With another key too: an agent told to plan again would make the same change twice.
				const standing = this.recent(Number.POSITIVE_INFINITY).find(({ record }) => record.change === change);
				if (standing?.record.outcome === 'applied' && !standing.undone && ownerOf(standing.record.actor) === ownerOf(caller.actor)) {
					return { record: standing.record, replayed: true };
				}
				throw this.planGone(change);
			}
			this.requireAvailable(plan.operation, caller.gate);
			requireScopes(plan.scopes, caller.scopes, caller.limit);
			// The plan may be another session's.
			requireFolder([plan.path, plan.to], caller.limit);
			this.refuseTemplateChange(plan, caller.gate);
			const record = await this.commit(plan, {
				change,
				operation: plan.operation,
				actor: caller.actor,
				key,
				requestId: caller.requestId,
				undoes: null,
			});
			this.plans.delete(change);
			return { record, replayed: false };
		});
	}

	async undo(change: string, key: string, caller: ChangeCaller): Promise<ChangeResult> {
		requireFeature('changes', caller.gate);
		return this.next(caller.deadlineAtMs, () => this.undoNow(change, key, caller.actor, caller.requestId, caller));
	}

	/** The Undo button in settings. It works with the feature off: the switch is about agents. */
	async undoAsUser(change: string): Promise<ChangeRecord> {
		const actor: JournalActor = { actorId: 'user', parentId: null, tier: 'user', clientId: null, sessionId: null };
		const id = this.deps.newId();
		return (await this.next(Number.POSITIVE_INFINITY, () => this.undoNow(change, id, actor, id))).record;
	}

	/** Settled changes, newest first, with whether each has been undone since. */
	recent(limit: number): readonly { readonly record: ChangeRecord; readonly undone: boolean }[] {
		const undone = new Set<string>();
		const shown: { readonly record: ChangeRecord; readonly undone: boolean }[] = [];
		for (const record of [...this.deps.history.changes()].reverse()) {
			if (shown.length === limit) {
				break;
			}
			const wasUndone = undone.has(record.change);
			// A change whose undo was itself undone stands again.
			if (record.undoes !== null && record.outcome === 'applied' && !wasUndone) {
				undone.add(record.undoes);
			}
			shown.push({ record, undone: wasUndone });
		}
		return shown;
	}

	async prune(): Promise<void> {
		await this.next(Number.POSITIVE_INFINITY, () => this.deps.history.prune());
	}

	async clearHistory(): Promise<void> {
		await this.next(Number.POSITIVE_INFINITY, () => this.deps.history.clear());
	}

	private async undoNow(
		change: string,
		key: string,
		actor: JournalActor,
		requestId: string,
		agent?: ChangeCaller,
	): Promise<ChangeResult> {
		const first = this.firstAnswer(key, actor, (record) => record.undoes === change);
		if (first !== null) {
			return first;
		}
		this.requireHistory();
		const done = this.appliedChange(change);
		if (done === undefined) {
			throw new ApiError(
				'INVALID_ARGUMENT',
				'No applied change with this id is kept, so there is nothing to undo. The id is the change_id in the answer to apply_changes.',
				{ retryable: false, recovery: { action: 'correct_request_parameters', parameters: { field: 'change_id' } } },
			);
		}
		if (agent !== undefined && done.to === null && done.before === null) {
			// Undoing a create, or somebody's undo of a delete, is a delete.
			requireFeature('delete', agent.gate);
			requireScopes([OPERATION_SCOPES.delete_file], agent.scopes, agent.limit);
		}
		const newText = done.to !== null || done.before === null ? null : await this.deps.history.text(done.before);
		if (done.to === null && done.before !== null && newText === null) {
			throw journalUnavailable('The earlier text of this note is missing from the change history.');
		}
		const effect: Effect = {
			path: done.to ?? done.path,
			to: done.to === null ? null : done.path,
			before: done.after,
			after: done.before,
			newText,
		};
		if (agent !== undefined) {
			requireFolder([effect.path, effect.to], agent.limit);
			this.refuseTemplateChange(effect, agent.gate);
		}
		const id = this.deps.newId();
		const record = await this.commit(effect, { change: id, operation: 'undo', actor, key, requestId, undoes: change });
		return { record, replayed: false };
	}

	/**
	 * One change at a time.
	 *
	 * shortcut: one queue for the whole vault, not one for each note. It also orders the journal and closes
	 * the race between two requests with the same key. A change takes about 50 ms, nearly all of it forcing
	 * the intent to disk; split it by note when a team really waits here.
	 */
	private next<T>(deadlineAtMs: number, work: () => Promise<T>): Promise<T> {
		const turn = this.queue.then(() => {
			if (this.stopped) {
				throw new ApiError('TRANSPORT_DISABLED', 'The plugin was unloaded. Nothing was changed.', { retryable: false });
			}
			if (this.deps.now() >= deadlineAtMs) {
				throw new ApiError('RATE_LIMITED', 'Other changes were still being written. Nothing was changed.', {
					recovery: { action: 'retry_after_delay', parameters: { retry_after_ms: BUSY_RETRY_MS } },
				});
			}
			return work();
		});
		this.queue = turn.catch(() => undefined);
		return turn;
	}

	/** Every check a change must pass before it is planned, and what it would do. */
	private async prepare(
		request: PlanRequest,
		caller: ChangeCaller,
	): Promise<{ readonly effect: Effect; readonly diff: NoteDiff }> {
		const { operation } = request;
		const { type } = operation;
		this.requireAvailable(type, caller.gate);
		checkAll({
			path: () => requireNotePath(request.path, type === 'create_file' || type === 'create_from_template'),
			to_path: () => {
				if (operation.type === 'move_file') {
					requireNotePath(operation.to_path, true, 'operation.to_path');
				}
			},
			expected_revision: () => requireFittingRevision(request),
		});
		requireFolder([request.path, operation.type === 'move_file' ? operation.to_path : null], caller.limit);
		if (type === 'create_from_template') {
			// A template is a program, so even a plan needs the right to create.
			requireScopes([OPERATION_SCOPES.create_from_template], caller.scopes, caller.limit);
		}
		const worked = await this.effectOf(request);
		this.refuseTemplateChange(worked.effect, caller.gate);
		return worked;
	}

	private requireAvailable(operation: OperationType, gate: GateContext): void {
		requireFeature('changes', gate);
		if (operation === 'delete_file') {
			requireFeature('delete', gate);
		}
		if (operation === 'create_from_template') {
			requireFeature('templates', gate);
		}
		this.requireHistory();
	}

	/** Templates are programs, so while agents may use them, agents may not write them. */
	private refuseTemplateChange({ path, to, after }: Effect, gate: GateContext): void {
		const folder = this.deps.templates?.folder() ?? null;
		if (folder !== null && after !== null && gate.enabled.includes('templates') && isInside(folder, to ?? path)) {
			throw new ApiError(
				'PERMISSION_DENIED',
				`Agents cannot change notes in ${folder} while "Templates" is on, because templates can run code. Ask the user to do it.`,
				{ retryable: false, recovery: { action: 'ask_user_to_change_template' }, details: { folder } },
			);
		}
	}

	private requireTemplates(): TemplatePort {
		if (this.deps.templates === undefined) {
			throw new ApiError('INTERNAL_ERROR', 'No template service is composed into this app.', { retryable: false });
		}
		return this.deps.templates;
	}

	private requireHistory(): void {
		if (this.problem() !== null) {
			throw journalUnavailable();
		}
	}

	private appliedChange(change: string): ChangeRecord | undefined {
		return this.newest((record) => record.change === change && record.outcome === 'applied');
	}

	private newest(matches: (record: ChangeRecord) => boolean): ChangeRecord | undefined {
		return [...this.deps.history.changes()].reverse().find(matches);
	}

	/** What this key already did, so a retry never does it twice. A refused or failed attempt does not use the key up. */
	private firstAnswer(
		key: string,
		actor: JournalActor,
		same: (record: ChangeRecord) => boolean,
	): ChangeResult | null {
		const record = this.newest(
			(each) =>
				each.key === key &&
				ownerOf(each.actor) === ownerOf(actor) &&
				(each.outcome === 'applied' || each.outcome === 'unknown'),
		);
		if (record === undefined) {
			return null;
		}
		if (!same(record)) {
			throw new ApiError('INVALID_ARGUMENT', 'This idempotency key was already used for another change. Use a new one.', {
				retryable: false,
				recovery: { action: 'correct_request_parameters', parameters: { field: 'idempotency_key' } },
			});
		}
		if (record.outcome === 'unknown') {
			throw unconfirmed(record.path);
		}
		return { record, replayed: true };
	}

	private planGone(change: string): ApiError {
		const applied = this.appliedChange(change);
		return applied === undefined
			? new ApiError('PLAN_EXPIRED', 'This plan does not exist any more. Plans last ten minutes and end when Obsidian restarts. Plan the change again.', {
					retryable: false,
					recovery: { action: 'plan_again' },
				})
			: new ApiError('PLAN_EXPIRED', 'This plan was already applied, and undone since or applied by somebody else. Read the note first.', {
					retryable: false,
					recovery: { action: 'read_latest', tool: 'read_note', parameters: { path: applied.path } },
				});
	}

	private async effectOf(request: PlanRequest): Promise<{ readonly effect: Effect; readonly diff: NoteDiff }> {
		const { path, expectedRevision, operation } = request;
		if (operation.type === 'create_file' || operation.type === 'create_from_template') {
			await this.requireState(path, null);
			const newText = withoutBom(
				operation.type === 'create_file' ? operation.content : await this.requireTemplates().render(operation.template, path, operation.answers ?? {}),
			);
			return {
				effect: { path, to: null, before: null, after: revisionOf(newText), newText },
				diff: diffOf('', newText),
			};
		}
		const oldText = (await this.requireState(path, expectedRevision)) ?? '';
		if (operation.type === 'move_file') {
			await this.requireState(operation.to_path, null);
			return {
				effect: { path, to: operation.to_path, before: expectedRevision, after: expectedRevision, newText: null },
				diff: diffOf('', ''),
			};
		}
		if (operation.type === 'delete_file') {
			return {
				effect: { path, to: null, before: expectedRevision, after: null, newText: null },
				diff: diffOf(oldText, ''),
			};
		}
		const newText = editNote(oldText, operation);
		if (newText === oldText) {
			throw invalidOperation('This would change nothing: the note already reads that way.', { field: 'operation' });
		}
		return {
			effect: { path, to: null, before: revisionOf(oldText), after: revisionOf(newText), newText },
			diff: diffOf(oldText, newText),
		};
	}

	/** Refuse unless the note is at this revision, absent for null, or there for `ANY_REVISION`. Returns its text. */
	private async requireState(path: string, revision: string | null): Promise<string | null> {
		const file = await this.deps.files.getFile(path);
		if (file === null) {
			if (revision !== null) {
				throw noteNotFound(path);
			}
			return null;
		}
		const { content } = await this.deps.files.read(path);
		if (revision !== ANY_REVISION && revisionOf(content) !== revision) {
			throw conflict(path, revision === null ? null : revisionOf(content));
		}
		return content;
	}

	private async commit(
		effect: Effect,
		about: Pick<ChangeIntent, 'change' | 'operation' | 'actor' | 'key' | 'requestId' | 'undoes'>,
	): Promise<ChangeRecord> {
		const { path, to, before, after } = effect;
		const oldText = await this.requireState(path, before);
		if (to !== null) {
			await this.requireState(to, null);
		}
		const intent: ChangeIntent = { ...about, path, to, before, after };
		await this.deps.history.begin(intent, to === null ? oldText : null);
		try {
			await this.perform(effect);
		} catch (error: unknown) {
			if (error instanceof ApiError && error.code === 'REVISION_CONFLICT') {
				await this.deps.history.finish(intent.change, 'conflict');
				throw error;
			}
			const outcome = await settle(intent, (each) => this.deps.writer.revisionAt(each)).catch(() => 'unknown' as const);
			const record = await this.deps.history.finish(intent.change, outcome);
			if (outcome === 'applied') {
				return record;
			}
			if (outcome === 'unknown') {
				throw unconfirmed(path, error);
			}
			throw new ApiError('INTERNAL_ERROR', 'Obsidian could not save this change. The note is as it was.', {
				retryable: true,
				cause: error,
			});
		}
		return this.deps.history.finish(intent.change, 'applied');
	}

	private async perform({ path, to, before, after, newText }: Effect): Promise<void> {
		const { writer } = this.deps;
		if (this.stopped) {
			throw new Error('the plugin was unloaded before this change was made');
		}
		if (before !== null && (to !== null || after === null)) {
			// Obsidian moves and deletes without a callback, so this look, right before it, is the closest check there is.
			const revision = await writer.revisionAt(path);
			if (revision !== before) {
				throw conflict(path, revision);
			}
		}
		if (to !== null) {
			await writer.move(path, to);
		} else if (before === null) {
			await writer.create(path, newText ?? '');
		} else if (after === null) {
			await writer.trash(path);
		} else {
			let current: string | null = null;
			try {
				await writer.edit(path, (text) => {
					// The check and the change share this one synchronous block, so nothing can come between them.
					const revision = revisionOf(text);
					if (revision !== before) {
						current = revision;
						throw conflict(path, revision);
					}
					return newText ?? '';
				});
			} catch (error: unknown) {
				throw current === null ? error : conflict(path, current);
			}
		}
	}
}

/** The hint holds only what `read_note` takes. The revision stays in `details`, unsent: with it, an agent could write over text it has not seen. */
export function conflict(path: string, currentRevision: string | null): ApiError {
	return new ApiError(
		'REVISION_CONFLICT',
		currentRevision === null
			? 'That path is taken, perhaps in other letter case, or its note is gone. Nothing was written.'
			: 'The note is not at the revision you expected. Nothing was written.',
		{
			retryable: false,
			recovery: { action: 'read_latest', tool: 'read_note', parameters: { path } },
			details: { current_revision: currentRevision },
		},
	);
}

/** The same conflict, with the way out that needs no read. Not when it is unknown what was written: that could be done twice. */
function offeringAny(error: unknown, path: string): unknown {
	if (!(error instanceof ApiError) || error.code !== 'REVISION_CONFLICT' || typeof error.details?.['current_revision'] !== 'string') {
		return error;
	}
	return new ApiError(error.code, `${error.message} Send the same change with expected_revision "any": it needs no read.`, {
		retryable: error.retryable,
		recovery: { action: 'send_again_with', tool: 'change_note', parameters: { path, expected_revision: ANY_REVISION } },
	});
}

function backAgain(path: string): ApiError {
	return new ApiError(
		'REVISION_CONFLICT',
		'You already made this correction, and the same text is in the note again, perhaps as somebody else\'s. Nothing was written. ' +
			'Read the note. If you mean this text too, send a longer find that only its place holds, or pass the revision.',
		{ retryable: false, recovery: { action: 'read_latest', tool: 'read_note', parameters: { path } } },
	);
}

function unconfirmed(path: string, cause?: unknown): ApiError {
	return new ApiError(
		'REVISION_CONFLICT',
		'It is not known whether this change was applied, and the note has changed since. Read it before planning again.',
		{ retryable: false, recovery: { action: 'read_latest', tool: 'read_note', parameters: { path } }, cause },
	);
}

export function journalUnavailable(message?: string): ApiError {
	return new ApiError(
		'JOURNAL_UNAVAILABLE',
		message ?? 'Changes cannot be recorded, so none are made. The user can see why in Obsidian settings → Multi-Agent MCP.',
		{ retryable: false, recovery: { action: 'ask_user_to_check_change_history' } },
	);
}

/** Whether this operation takes what the agent sent as the revision, before the note is looked at. */
function requireFittingRevision({ expectedRevision, operation }: PlanRequest): void {
	const creates = operation.type === 'create_file' || operation.type === 'create_from_template';
	const message =
		creates && expectedRevision !== null
			? `${operation.type} needs expected_revision to be null: the note must not exist yet.`
			: !creates && expectedRevision === null
				? 'Pass the revision you read as expected_revision. Only creating a note takes null.'
				: expectedRevision === ANY_REVISION && !takesAnyRevision(operation)
					? 'Only append_to_section, and replace_text with expected_count 1, take "any". Read the note and pass its revision.'
					: null;
	if (message !== null) {
		throw invalidOperation(message, { field: 'expected_revision' });
	}
}

/** Characters some system refuses in a file name, or that break a link to the note. */
const UNSAFE_NAME = /[\\:*?"<>|#^[\]\p{Cc}]/u;

function requireNotePath(path: string, isNew: boolean, field = 'path'): void {
	const message = !path.endsWith('.md')
		? 'Only Markdown notes can be changed, so the path must end in .md.'
		: isNew && (UNSAFE_NAME.test(path) || path.split('/').some((part) => /[. ]$/.test(part)))
			? 'A new path may not hold \\ : * ? " < > | # ^ [ ] or control characters, or a part ending in a dot or a space.'
			: null;
	if (message !== null) {
		throw new ApiError('INVALID_PATH', message, {
			retryable: false,
			recovery: { action: PATH_RECOVERY_ACTION, parameters: { field } },
		});
	}
}
