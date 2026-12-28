/** One Dataview query, bounded and refused where needed. What Dataview does with it cannot be stopped once it runs. */

import { ApiError } from '../../errors.js';
import { requireFeature, type GateContext } from '../features/gate.js';
import { InFlightLimiter, RateLimiter, RequestGuard } from '../ratelimit.js';
import type { DataviewFailure, DataviewPort, DataviewTable, VaultFile, VaultReader } from '../vault/ports.js';

/** Twice the slowest catch-up measured for ordinary notes. See docs/internal/research/2026-12-28-1308-dataview-trial.md. */
export const CATCH_UP_MS = 220;
/** With more notes to read than this the wait is too short to help, and looking at all of them again and again would slow Dataview down. */
const MOST_WAITED_FOR = 50;
/** With the same notes missing for this long, Dataview is stuck on them rather than reading. */
export const STUCK_AFTER_MS = 5_000;
const NOT_READY_RETRY_MS = 2_000;

/** How long a query waits for its turn before it is refused. Long, because an agent cannot wait by itself: it asks again at once. */
export const TURN_WAIT_MS = 10_000;
/** The longest rest. A computer that slept during a query would count as a very long one. */
const LONGEST_REST_MS = 5_000;

/** The notes Dataview had not read when a query last looked, with their modified time, and since when it is these. Shared by all agents. */
export interface MissingNotes {
	notes: ReadonlyMap<string, number>;
	sinceMs: number;
}

export interface DataviewDependencies {
	readonly dataview: DataviewPort;
	readonly files: VaultReader;
	readonly gate: GateContext;
	readonly now: () => number;
	readonly deadlineAtMs: number | null;
	readonly yieldToEventLoop: () => Promise<void>;
	/** Kept between requests, and changed here. */
	readonly missing: MissingNotes;
	/** Run the query when it is its turn. See `createTurns`. */
	readonly inTurn: <T>(work: () => Promise<T>) => Promise<T>;
}

export interface DataviewAnswer extends DataviewTable {
	readonly notes: number;
	readonly behind: number;
	readonly revision: string;
	/** Names after FROM that no note has, when there are no rows. Dataview answers as if they were right. */
	readonly unknown: readonly string[];
}

export interface TurnRequest {
	readonly credentialId: string;
	readonly now: () => number;
	/** On a timer, so that the wait does not keep the computer busy. */
	readonly pause: () => Promise<void>;
}

/**
 * One query at a time, the agents in turn, and after each a rest as long as the query took. A query holds Obsidian still and cannot be
 * stopped, so this is what leaves the user half of the time, however many agents ask and however often.
 */
export function createTurns(): <T>(request: TurnRequest, work: () => Promise<T>) => Promise<T> {
	const guard = new RequestGuard({
		// Only the queue is wanted here. The read was charged when the request was admitted.
		limiter: new RateLimiter({ perCredential: { burst: 0, refillPerSecond: 0 }, global: { burst: 0, refillPerSecond: 0 } }),
		inFlight: new InFlightLimiter({ globalCap: 1, perCredentialCap: 1, maxWaitMs: TURN_WAIT_MS }),
	});
	let restUntilMs = 0;
	return async ({ credentialId, now, pause }, work) => {
		const turn = await guard.admit({ credentialId, expectedCost: 0, now, yieldToEventLoop: pause });
		try {
			while (now() < restUntilMs) {
				await pause();
			}
			const startedMs = now();
			try {
				return await work();
			} finally {
				restUntilMs = now() + Math.min(now() - startedMs, LONGEST_REST_MS);
			}
		} finally {
			turn.release();
		}
	};
}

function refuse(message: string, details: Readonly<Record<string, unknown>> = {}, cause?: string): ApiError {
	return new ApiError('INVALID_ARGUMENT', message, {
		retryable: false,
		recovery: { action: 'correct_request_parameters', tool: 'query_dataview', parameters: { field: 'query' } },
		details: { field: 'query', ...details },
		cause,
	});
}

/**
 * Refuse what an agent should not send. Only the first rule is a wall: Dataview takes no other spelling of it. The others stop honest
 * mistakes, because a function's name can be put together, and FROM can name the whole vault.
 */
function checkQuery(query: string): void {
	if (query.includes('csv(')) {
		throw refuse('csv( is not allowed: it can send a request to a web address.');
	}
	const bare = query.replace(/"(?:\\[\s\S]|[^"\\])*"|\[\[[^[\]]*\]\]|\/\/[^\n]*/g, (part) => (part.startsWith('/') ? ' ' : part.slice(0, 1).repeat(2)));
	if (!/^\s*(?:table|list|task)\b/i.test(bare)) {
		throw refuse('Start the query with TABLE, LIST, or TASK.');
	}
	const pattern = /\b(?:regextest|regexmatch|regexreplace|split)\s*\(/i.exec(bare);
	if (pattern !== null) {
		throw refuse(`${pattern[0].replace(/\s*\($/, '')} is not allowed: a slow pattern would freeze Obsidian. Use contains, startswith, or endswith.`);
	}
	if (!/(?:^|[^\p{L}\p{N}_.#-])from\s+(?:["#(!-]|\[\[|outgoing\()/iu.test(bare)) {
		throw refuse('Say where to look, right after the first line: FROM "Folder" or FROM #tag.');
	}
}

function failed(failure: DataviewFailure, ownLine: number): ApiError {
	if (failure.kind === 'every_row_failed') {
		return refuse(
			`The calculation failed for every row, in this step: ${failure.step}. A field may hold another kind of value than the query expects.`,
			{ step: failure.step },
		);
	}
	if (failure.kind === 'refused') {
		return refuse('Dataview refused the query. FROM comes once, before every other line, and LIMIT takes a number.', {}, failure.cause);
	}
	const { line, column } = failure;
	return line === null || column === null || line >= ownLine
		? refuse('The query is not finished. Something is missing at its end, such as a value or a closing quote.')
		: refuse(`Dataview cannot read the query at line ${String(line)}, column ${String(column)}.`, { line, column });
}

/** The quoted names after FROM that are neither a note nor a folder with notes in it. */
function unknownNames(query: string, files: readonly VaultFile[]): readonly string[] {
	const from = /\bfrom\s((?:"(?:\\.|[^"\\])*"|[^"])*?)(?:\b(?:where|sort|flatten|group|limit)\b|$)/i.exec(query)?.[1] ?? '';
	const names = Array.from(from.matchAll(/"((?:\\.|[^"\\])*)"/g), ([, name = '']) => name.replace(/\/$/, ''));
	return names.filter((name) => name !== '' && !files.some(({ path }) => path === name || path === `${name}.md` || path.startsWith(`${name}/`)));
}

/** Ask Dataview, after giving it a moment to read what was just written. One row more than `limit` proves that there is more. */
export async function queryDataview(query: string, limit: number, deps: DataviewDependencies): Promise<DataviewAnswer> {
	requireFeature('dataview', deps.gate);
	checkQuery(query);
	const { dataview, missing } = deps;

	const files = await deps.files.listMarkdownFiles();
	let behind = dataview.behind(files);
	const until = Math.min(deps.now() + CATCH_UP_MS, deps.deadlineAtMs ?? Infinity);
	const isNew = ({ path, mtime }: VaultFile): boolean => missing.notes.get(path) !== mtime;
	while (behind.length <= MOST_WAITED_FOR && behind.some((file) => isNew(file) || !dataview.finishedFirstPass()) && deps.now() < until) {
		await deps.yieldToEventLoop();
		// Looked up again, because another agent may have changed or deleted one meanwhile.
		const now = await Promise.all(behind.map(({ path }) => deps.files.getFile(path)));
		behind = dataview.behind(now.filter((file) => file !== null));
	}
	if (behind.length !== missing.notes.size || behind.some(isNew)) {
		missing.notes = new Map(behind.map(({ path, mtime }) => [path, mtime]));
		missing.sinceMs = deps.now();
	}

	// By time, not by the last query having seen the same: with several agents that was a moment ago.
	if (behind.length > 0 && !dataview.finishedFirstPass() && deps.now() - missing.sinceMs < STUCK_AFTER_MS) {
		throw new ApiError('INTEGRATION_UNAVAILABLE', `Dataview is still reading the vault: ${String(behind.length)} of ${String(files.length)} notes are left.`, {
			retryable: true,
			recovery: { action: 'retry_after_delay', parameters: { retry_after_ms: NOT_READY_RETRY_MS } },
			details: { feature: 'dataview', reason: 'not_ready' },
		});
	}

	const answer = await deps.inTurn(async () => dataview.run(`${query}\nLIMIT ${String(limit + 1)}`, limit + 1));
	if ('kind' in answer) {
		throw failed(answer, query.split('\n').length + 1);
	}
	return { ...answer, notes: files.length, behind: behind.length, revision: dataview.revision(), unknown: answer.rows.length === 0 ? unknownNames(query, files) : [] };
}
