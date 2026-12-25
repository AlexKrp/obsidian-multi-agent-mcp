/** What a session may not do although its credential may, and the refusals that say so. */

import { ApiError } from '../../errors.js';
import { isInside } from '../vault/paths.js';
import type { Scope } from './scopes.js';

export interface SessionLimit {
	/** Changes are only possible in this folder. Null is the whole vault. */
	readonly folder: string | null;
	/** Who set it: the agent that opened this session for another one, or the agent that uses it. */
	readonly why: 'opener' | 'own';
}

const NEXT_STEP: Readonly<Record<SessionLimit['why'], { readonly text: string; readonly recovery: { readonly action: string; readonly tool?: string } }>> = {
	opener: {
		text: 'The agent that opened this session decided that. Do not try again: report it to that agent.',
		recovery: { action: 'report_to_orchestrator' },
	},
	own: {
		text: 'It was opened that way. If the task needs more, open another session.',
		recovery: { action: 'open_session', tool: 'open_session' },
	},
};

export function requireScopes(needed: readonly Scope[], held: readonly Scope[], limit: SessionLimit | null): void {
	const missing = needed.filter((scope) => !held.includes(scope));
	if (missing.length === 0) {
		return;
	}
	const scopes = `${missing.length === 1 ? 'the scope' : 'the scopes'} ${missing.join(', ')}`;
	throw limit === null
		? new ApiError('PERMISSION_DENIED', `This credential does not hold ${scopes}.`, {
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
	throw new ApiError('PERMISSION_DENIED', `This session can only change notes in ${folder}. ${NEXT_STEP[limit.why].text}`, {
		retryable: false,
		recovery: NEXT_STEP[limit.why].recovery,
		details: { folder },
	});
}
