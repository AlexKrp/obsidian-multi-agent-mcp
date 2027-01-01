/** What a session may not do although its credential may, and the refusals that say so. */

import { ApiError, type RecoveryHint } from '../../errors.js';
import { isInside } from '../vault/paths.js';
import type { Scope } from './scopes.js';

export interface SessionLimit {
	/** Changes are only possible in this folder. Null is the whole vault. */
	readonly folder: string | null;
	/**
	 * Where it comes from: the agent that opened this session for another one, the agent that uses it, or
	 * a `lead` credential, whose sessions only read until one asked by name and the user allowed it.
	 */
	readonly why: 'opener' | 'own' | 'unasked' | 'waiting' | 'refused';
}

// "Without this session", because one opened with it never gets more than it has, and the agent would be refused here again.
const NEXT_STEP: Readonly<Record<SessionLimit['why'], { readonly text: string; readonly recovery: RecoveryHint }>> = {
	opener: {
		text: 'The agent that opened this session decided that. Do not try again: report it to that agent.',
		recovery: { action: 'report_to_opener' },
	},
	own: {
		text: 'It was opened that way. If the task needs more, open another without passing this one, and go on with the new one.',
		recovery: { action: 'open_session', tool: 'open_session' },
	},
	unasked: {
		text:
			'If you lead this task, call open_session without this session, with a name and rights "write". The user decides ' +
			'in Obsidian, and you go on with the new session. ' +
			'If another agent started you, report it to that agent.',
		recovery: { action: 'open_session', tool: 'open_session', parameters: { name: 'lead', rights: 'write' } },
	},
	// Not "retry later": an agent told that would ask again and again.
	waiting: {
		text: 'The user has not allowed it yet. Tell them to press Allow in Obsidian, then stop until they answer you.',
		recovery: { action: 'ask_user_to_allow_changes' },
	},
	refused: {
		text: 'The user said no in Obsidian. Report that, and do not ask again.',
		recovery: { action: 'report_to_user' },
	},
};

export function refusedByUser(): ApiError {
	return new ApiError('PERMISSION_DENIED', NEXT_STEP.refused.text, { retryable: false, recovery: NEXT_STEP.refused.recovery });
}

export function requireScopes(needed: readonly Scope[], held: readonly Scope[], limit: SessionLimit | null): void {
	const missing = needed.filter((scope) => !held.includes(scope));
	if (missing.length === 0) {
		return;
	}
	const scopes = `${missing.length === 1 ? 'the scope' : 'the scopes'} ${missing.join(', ')}`;
	throw limit === null
		? new ApiError('PERMISSION_DENIED', `This credential does not hold ${scopes}. Ask the user to create one that does, in Obsidian settings → Multi-Agent MCP → Credentials.`, {
				retryable: false,
				recovery: { action: 'mint_credential', parameters: { scopes: missing } },
				details: { missing_scopes: missing },
			})
		: new ApiError('PERMISSION_DENIED', `This session does not hold ${scopes}. ${NEXT_STEP[limit.why].text}`, {
				retryable: false,
				recovery: NEXT_STEP[limit.why].recovery,
				details: { missing_scopes: missing },
			});
}

/** Refuse a change to a note outside the folder. A move has two paths, and both count. */
export function requireFolder(paths: readonly (string | null)[], limit: SessionLimit | null): void {
	const folder = limit?.folder ?? null;
	if (limit === null || folder === null || paths.every((path) => path === null || isInside(folder, path))) {
		return;
	}
	const { recovery, text } = NEXT_STEP[limit.why];
	throw new ApiError('PERMISSION_DENIED', `This session can only change notes in ${folder}. ${text}`, {
		retryable: false,
		// A new session that asks for the same folder would be refused the same way.
		recovery: recovery.tool === undefined ? { ...recovery, parameters: { folder } } : recovery,
		details: { folder },
	});
}
