/** The API log: Obsidian's developer console, and the lines of it that are kept on disk. */

import type { ApiLog } from '../core/log.js';
import type { LogLine } from './request-log.js';

const NAME = 'Agentic Obsidian:';
const MAX_CAUSES = 3;
const MAX_NAME = 120;

/** `isDebugOn` is asked for every line, so the switch in the settings works at once. */
export function createApiLog(isDebugOn: () => boolean, keep: (line: LogLine) => void): ApiLog {
	return {
		request: (record) => keep({ level: 'info', event: 'request', ...record }),
		error: (what, about, error) => {
			console.error(NAME, what, about, error);
			keep({ level: 'error', event: 'error', request_id: about['request_id'] ?? null, what, ...describe(error) });
		},
		debug: (what, about = {}, error) => {
			if (isDebugOn()) {
				// Not `console.debug`, which the console hides until its own level is changed too.
				console.warn(NAME, what, about, ...(error === undefined ? [] : [error]));
			}
		},
	};
}

/** What may go to disk about an error: never its message, which can quote a note. */
function describe(error: unknown, depth = 1): Readonly<Record<string, unknown>> {
	if (!(error instanceof Error)) {
		return { error: typeof error };
	}
	const { code } = error as { code?: unknown };
	return {
		error: error.name.slice(0, MAX_NAME),
		error_code: typeof code === 'string' ? code.slice(0, MAX_NAME) : typeof code === 'number' ? code : null,
		stack: framesOf(error),
		...(error.cause === undefined || depth === MAX_CAUSES ? {} : { cause: describe(error.cause, depth + 1) }),
	};
}

/** The stack without the message in front of it, and without folders, which name places outside the vault. */
function framesOf(error: Error): readonly string[] {
	const stack = error.stack ?? '';
	const at = stack.indexOf(error.message);
	return (at < 0 ? stack : stack.slice(at + error.message.length))
		.split('\n')
		.filter((line) => /^\s+at .*:\d+:\d+\)?$/.test(line))
		.map((line) => line.trim().replace(/(\(|at )[^()]*[\\/]/g, '$1'));
}
