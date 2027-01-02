/** The Smart Connections index behind `SemanticPort`. None of what is read here is a public API. */

import type { App } from 'obsidian';

import type { SemanticHit, SemanticPort } from '../core/vault/ports.js';
import { ApiError } from '../errors.js';
import { pluginOf } from './dependencies-obsidian.js';

/** For one answer of the model, and for the first load of the index. */
const WAIT_LIMIT_MS = 15_000;
/** Many sections of one note can come first, so more are asked for than are shown. */
const SECTIONS_PER_NOTE = 5;
/** Smart Connections takes about 0.03 ms to look up a section, so a vault with 20,000 of them would freeze Obsidian. */
const SLICE_MS = 12;

type Vector = ArrayLike<number>;
interface Item {
	readonly path: string;
	readonly vec?: Vector | undefined;
	readonly is_unembedded?: boolean;
	readonly source?: Item;
	readonly lines?: readonly number[];
	filter(options: object): boolean;
	readonly last_import?: { readonly mtime?: number };
}
interface Collection {
	readonly items: Readonly<Record<string, Item>>;
	readonly embed_model?: {
		embed(input: { readonly embed_input: string; readonly purpose: string }): Promise<{ readonly vec?: Vector } | undefined>;
	};
}
interface Environment {
	readonly state?: string;
	/** True since 4.7.3: the index is loaded when somebody asks for it, not when Obsidian starts. */
	readonly defer_loading?: boolean;
	/** All callers share one load. */
	load?(): Promise<unknown>;
	readonly smart_sources?: Collection;
	readonly smart_blocks?: Collection;
}

function notReady(message: string, cause?: unknown): ApiError {
	return new ApiError('INTEGRATION_UNAVAILABLE', message, {
		retryable: true,
		recovery: { action: 'retry_later_or_search_text' },
		details: { feature: 'search', reason: 'not_ready' },
		cause,
	});
}

function similarity(a: Vector, b: Vector): number {
	let [dot, ofA, ofB] = [0, 0, 0];
	for (let at = 0; at < a.length; at += 1) {
		const [x, y] = [a[at] ?? 0, b[at] ?? 0];
		dot += x * y;
		ofA += x * x;
		ofB += y * y;
	}
	return dot === 0 ? 0 : dot / Math.sqrt(ofA * ofB);
}

/** What `work` gives in time, or why it failed. Neither when it is late. */
async function inTime<T>(work: Promise<T> | undefined): Promise<{ readonly value?: T | undefined; readonly failure?: unknown }> {
	let timer: number | undefined;
	const late = new Promise<object>((resolve) => {
		timer = window.setTimeout(() => resolve({}), WAIT_LIMIT_MS);
	});
	const done = Promise.resolve(work).then((value) => ({ value }), (failure: unknown) => ({ failure }));
	const result = await Promise.race([done, late]);
	window.clearTimeout(timer);
	return result;
}

export function createSmartConnectionsPort(app: App): SemanticPort {
	/** What the plugin's own `nearest` does, but in slices. */
	async function nearestIn(items: readonly Item[], vector: Vector, filter: { readonly limit: number }, yieldToEventLoop: () => Promise<void>) {
		const found: { readonly item: Item; readonly score: number }[] = [];
		let until = performance.now() + SLICE_MS;
		for (const item of items) {
			if (performance.now() > until) {
				await yieldToEventLoop();
				until = performance.now() + SLICE_MS;
			}
			const vec = item.filter(filter) ? item.vec : undefined;
			if (vec?.length === vector.length) {
				found.push({ item, score: similarity(vector, vec) });
			}
		}
		return found.sort((a, b) => b.score - a.score).slice(0, filter.limit);
	}

	return {
		async nearest(to, { prefix, limit, yieldToEventLoop }) {
			const environment = (pluginOf(app, 'smart-connections') as { readonly env?: Environment } | null)?.env;
			const { failure } = environment?.defer_loading === true && environment.state !== 'loaded' ? await inTime(environment.load?.()) : {};
			const notes = environment?.smart_sources;
			if (environment?.state !== 'loaded' || notes?.embed_model === undefined || notes.items === undefined) {
				throw notReady('Smart Connections is still loading its index.', failure);
			}

			let vector: Vector | undefined;
			if ('path' in to) {
				vector = notes.items[to.path]?.vec;
				if (vector === undefined) {
					throw new ApiError(
						'INTEGRATION_UNAVAILABLE',
						'That note is not in the Smart Connections index. It is new, very short, or excluded there, so it may never be. ' +
							'Do not wait for it: leave related_to out and send query with what the note is about, or use search_text.',
						{
							retryable: false,
							recovery: { action: 'search_with_query', parameters: { field: 'related_to' } },
							details: { feature: 'search', reason: 'not_indexed' },
						},
					);
				}
			} else {
				const answer = await inTime(notes.embed_model.embed({ embed_input: to.query, purpose: 'query' }));
				vector = answer.value?.vec;
				if (vector === undefined) {
					throw notReady('The model in Smart Connections did not answer.', answer.failure);
				}
			}

			const filter = {
				limit: limit * SECTIONS_PER_NOTE,
				...(prefix === '' ? {} : { key_starts_with: `${prefix}/` }),
				...('path' in to ? { exclude_key_starts_with: to.path } : {}),
			};
			const hits: SemanticHit[] = [];
			for (const collection of [notes, environment.smart_blocks]) {
				for (const { item, score } of await nearestIn(Object.values(collection?.items ?? {}), vector, filter, yieldToEventLoop)) {
					const note = item.source ?? item;
					const [first] = item.lines ?? [];
					hits.push({
						path: note.path,
						line: first ?? null,
						score,
						indexedMtime: item.is_unembedded === true ? null : (note.last_import?.mtime ?? null),
					});
				}
			}
			return { hits, indexed: (path) => notes.items[path]?.vec !== undefined };
		},
	};
}
