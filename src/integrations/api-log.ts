/** The API log in Obsidian's developer console. */

import type { ApiLog } from '../core/log.js';

const NAME = 'Agentic Obsidian:';

/** `isDebugOn` is asked for every line, so the switch in the settings works at once. */
export function createConsoleLog(isDebugOn: () => boolean): ApiLog {
	return {
		error: (what, about, error) => console.error(NAME, what, about, error),
		debug: (what, about = {}, error) => {
			if (isDebugOn()) {
				// Not `console.debug`, which the console hides until its own level is changed too.
				console.warn(NAME, what, about, ...(error === undefined ? [] : [error]));
			}
		},
	};
}
