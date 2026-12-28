/** The Dataview plugin behind `DataviewPort`. It never calls `executeJs`, so no query can run code. */

import type { App } from 'obsidian';

import type { DataviewFailure, DataviewPort } from '../core/vault/ports.js';
import { ApiError } from '../errors.js';
import { pluginOf } from './dependencies-obsidian.js';

type Fields = Readonly<Record<string, unknown>>;
type Answer = { readonly successful: true; readonly value: Result } | { readonly successful: false; readonly error: string };
interface Result {
	readonly type: string;
	readonly values: readonly unknown[];
	readonly headers?: readonly string[];
	readonly idMeaning?: { readonly type: string };
	readonly primaryMeaning?: { readonly type: string };
}
interface Api {
	readonly index: {
		readonly initialized: boolean;
		readonly revision: number;
		readonly pages: ReadonlyMap<string, { readonly mtime: { toMillis(): number } }>;
	};
	query(source: string, originFile: undefined, settings: { readonly forceId: boolean }): Promise<Answer>;
}

function notReady(message: string, cause?: unknown): ApiError {
	return new ApiError('INTEGRATION_UNAVAILABLE', message, {
		retryable: true,
		recovery: { action: 'retry_later' },
		details: { feature: 'dataview', reason: 'not_ready' },
		cause,
	});
}

const isFields = (value: unknown): value is Fields => typeof value === 'object' && value !== null;

/** Characters of a task below its first line. Enough for a date there, and a long note under each task does not fill the answer. */
const MORE_MAX_CHARS = 200;

/** A task or list item: its first line as in the note, and the lines below, or null. Dataview takes the indent off those. */
function linesOf({ symbol, status, text, task }: Fields): readonly [string, string | null] {
	const [first = '', ...below] = String(text).split(/\r?\n/);
	const more = below.join('\n');
	return [
		task === true ? `${String(symbol)} [${String(status)}] ${first}` : `${String(symbol)} ${first}`,
		below.length === 0 ? null : more.length > MORE_MAX_CHARS ? `${more.slice(0, MORE_MAX_CHARS)}…` : more,
	];
}

function toJson(value: unknown): unknown {
	if (typeof value === 'string' || typeof value === 'boolean') {
		return value;
	}
	if (typeof value === 'number') {
		return Number.isFinite(value) ? value : null;
	}
	if (!isFields(value)) {
		return null;
	}
	if (Array.isArray(value)) {
		// `Array.from`, because the `map` of Dataview's own lists gives another such list.
		return Array.from(value as readonly unknown[], toJson);
	}
	if (value['isLuxonDateTime'] === true) {
		const date = value as unknown as Readonly<Record<'hour' | 'minute' | 'second' | 'millisecond', number>> & { toISO(): string | null; toISODate(): string | null };
		return date.hour + date.minute + date.second + date.millisecond === 0 ? date.toISODate() : date.toISO();
	}
	if (value['isLuxonDuration'] === true) {
		return (value as unknown as { toISO(): string | null }).toISO();
	}
	if ('$widget' in value) {
		return value['$widget'] === 'dataview:external-link' ? value['url'] : null;
	}
	if ('nodeType' in value) {
		return null;
	}
	if (typeof value['path'] === 'string' && 'embed' in value) {
		const { path, subpath, type } = value;
		return typeof subpath === 'string' && subpath !== '' ? `${path}#${type === 'block' ? '^' : ''}${subpath}` : path;
	}
	if (typeof value['symbol'] === 'string' && 'text' in value) {
		// Whole, one task holds every field of its note, the other tasks included.
		return linesOf(value).filter((part) => part !== null).join('\n');
	}
	return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, toJson(inner)]));
}

function* tasksIn(values: readonly unknown[]): Generator<Fields> {
	for (const value of values as readonly Fields[]) {
		if ('text' in value) {
			yield value;
		} else {
			yield* tasksIn(value['rows'] as readonly unknown[]);
		}
	}
}

function tableOf({ type, values, headers, idMeaning, primaryMeaning }: Result, limit: number) {
	const first = (idMeaning ?? primaryMeaning)?.type === 'group' ? 'group' : 'note';
	if (type === 'task') {
		const rows: unknown[][] = [];
		for (const task of tasksIn(values)) {
			if (rows.length === limit) {
				break;
			}
			const section = task['section'] as Fields | undefined;
			const [first, more] = linesOf(task);
			rows.push([task['path'], section?.['type'] === 'header' ? section['subpath'] : null, first, task['completed'], more]);
		}
		const columns = ['note', 'heading', 'task', 'completed'];
		return rows.some((row) => row[4] !== null) ? { columns: [...columns, 'more'], rows } : { columns, rows: rows.map((row) => row.slice(0, 4)) };
	}
	const shown = values.slice(0, limit);
	if (type === 'table' && headers !== undefined) {
		return { columns: [first, ...headers.slice(1)], rows: (shown as readonly (readonly unknown[])[]).map((row) => row.map(toJson)) };
	}
	if (type !== 'list') {
		throw new Error(`Dataview answered with a ${type}.`);
	}
	const pairs = shown.some((value) => isFields(value) && value['$widget'] === 'dataview:list-pair');
	return {
		columns: pairs ? [first, 'value'] : [first],
		rows: shown.map((value) => (pairs ? [toJson((value as Fields)['key']), toJson((value as Fields)['value'])] : [toJson(value)])),
	};
}

function failureOf(error: string): DataviewFailure {
	const step = /^Every row during (?:operation '(\w+)'|final data extraction)/.exec(error);
	if (step !== null) {
		return { kind: 'every_row_failed', step: step[1] ?? 'columns' };
	}
	if (!error.includes('PARSING FAILED')) {
		return { kind: 'refused', cause: error };
	}
	// The line is marked with ">", and the place with "^" on the line below it.
	const place = /^(> +(\d+) \| ).*\n( *\| *)\^/m.exec(error);
	return {
		kind: 'unreadable',
		line: place === null ? null : Number(place[2]),
		column: place === null ? null : (place[3] ?? '').length - (place[1] ?? '').length + 1,
	};
}

export function createDataviewPort(app: App): DataviewPort {
	function ready(): Api {
		const api = (pluginOf(app, 'dataview') as { readonly api?: Partial<Api> } | null)?.api;
		if (typeof api?.query !== 'function' || !(api.index?.pages instanceof Map)) {
			throw notReady('Dataview is still starting, or this version of it is not supported.');
		}
		return api as Api;
	}

	return {
		finishedFirstPass: () => ready().index.initialized,
		behind(files) {
			const { pages } = ready().index;
			return files.filter(({ path, mtime }) => pages.get(path)?.mtime.toMillis() !== mtime);
		},
		revision: () => String(ready().index.revision),
		async run(query, limit) {
			const api = ready();
			try {
				const answer = await api.query(query, undefined, { forceId: true });
				return answer.successful ? tableOf(answer.value, limit) : failureOf(answer.error);
			} catch (error) {
				throw notReady('Dataview did not answer in a form this plugin knows.', error);
			}
		},
	};
}
