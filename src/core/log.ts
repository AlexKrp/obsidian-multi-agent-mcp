/**
 * What the API says about itself while it runs. For the person at this computer, never for an agent.
 *
 * Errors from Obsidian and other plugins are passed on whole and can quote note text, so an
 * implementation that keeps anything on disk must leave their messages out. Never pass a token, a
 * body, or a query string.
 */

export type LogDetails = Readonly<Record<string, unknown>>;

/** One finished request, as the client saw it. The names are the ones in the log file. */
export interface RequestRecord {
	readonly request_id: string;
	readonly transport: 'rest' | 'mcp';
	/** The operation or tool, or what was asked for when there is no such thing. */
	readonly operation: string;
	readonly status: number;
	/** The error code of a refusal, or null. */
	readonly code: string | number | null;
	readonly ms: number;
	readonly bytes: number;
	readonly actor_id: string;
	readonly parent_id: string | null;
	readonly client_id: string | null;
	readonly session_id: string | null;
	/** Null when the request names no note in its address. The journal has the paths of changes. */
	readonly path: string | null;
}

export interface ApiLog {
	/** A request was answered. */
	request(record: RequestRecord): void;
	/** Something broke on this side. Always written. */
	error(what: string, about: LogDetails, error: unknown): void;
	/** A detail for finding a fault. Written only while the user has debug logging on. */
	debug(what: string, about?: LogDetails, error?: unknown): void;
}

export const NO_LOG: ApiLog = Object.freeze({ request: () => {}, error: () => {}, debug: () => {} });
