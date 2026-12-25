/**
 * What the API says about itself while it runs. For the person at this computer, never for an agent.
 *
 * Errors from Obsidian and other plugins are passed on whole and can quote note text, so an
 * implementation that keeps anything on disk must leave their messages out. Never pass a token, a
 * body, or a query string.
 */

export type LogDetails = Readonly<Record<string, unknown>>;

export interface ApiLog {
	/** Something broke on this side. Always written. */
	error(what: string, about: LogDetails, error: unknown): void;
	/** A detail for finding a fault. Written only while the user has debug logging on. */
	debug(what: string, about?: LogDetails, error?: unknown): void;
}

export const NO_LOG: ApiLog = Object.freeze({ error: () => {}, debug: () => {} });
