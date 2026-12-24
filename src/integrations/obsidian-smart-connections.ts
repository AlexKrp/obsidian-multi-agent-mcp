/** The Smart Connections index behind `SemanticPort`. None of what is read here is a public API. */

import type { App } from 'obsidian';

import type { SemanticHit, SemanticPort } from '../core/vault/ports.js';
import { ApiError } from '../errors.js';
import { pluginOf } from './dependencies-obsidian.js';

const EMBED_LIMIT_MS = 15_000;
/** Many sections of one note can come first, so more are asked for than are shown. */
const SECTIONS_PER_NOTE = 5;

type Vector = ArrayLike<number>;
interface Item {
	readonly path: string;
	readonly vec?: Vector | undefined;
	readonly is_unembedded?: boolean;
	readonly source?: Item;
	readonly lines?: readonly number[];
	readonly last_import?: { readonly mtime?: number };
}
interface Collection {
	readonly items: Readonly<Record<string, Item>>;
	readonly entities_vector_adapter: {
		nearest(vector: Vector, filter: object): Promise<readonly { readonly item: Item; readonly score: number }[]>;
	};
	readonly embed_model?: {
		embed(input: { readonly embed_input: string; readonly purpose: string }): Promise<{ readonly vec?: Vector } | undefined>;
	};
}
interface Environment {
	readonly state?: string;
	readonly smart_sources?: Collection;
	readonly smart_blocks?: Collection;
}

function notReady(message: string): ApiError {
	return new ApiError('INTEGRATION_UNAVAILABLE', message, {
		retryable: true,
		recovery: { action: 'retry_later_or_search_text', tool: 'search_text' },
		details: { feature: 'search', reason: 'not_ready' },
	});
}

export function createSmartConnectionsPort(app: App): SemanticPort {
	return {
		async nearest(to, { prefix, limit }) {
			const environment = (pluginOf(app, 'smart-connections') as { readonly env?: Environment } | null)?.env;
			const notes = environment?.smart_sources;
			if (environment?.state !== 'loaded' || notes?.embed_model === undefined || notes.items === undefined) {
				throw notReady('Smart Connections is still loading its index.');
			}

			let vector: Vector | undefined;
			if ('path' in to) {
				vector = notes.items[to.path]?.vec;
				if (vector === undefined) {
					throw notReady('That note is not in the Smart Connections index. It may be new, very short, or excluded there.');
				}
			} else {
				let timer: ReturnType<typeof setTimeout> | undefined;
				const late = new Promise<undefined>((resolve) => {
					timer = setTimeout(() => resolve(undefined), EMBED_LIMIT_MS);
				});
				const embedded = notes.embed_model.embed({ embed_input: to.query, purpose: 'query' }).catch(() => undefined);
				vector = (await Promise.race([embedded, late]))?.vec;
				clearTimeout(timer);
				if (vector === undefined) {
					throw notReady('The model in Smart Connections did not answer.');
				}
			}

			const filter = {
				limit: limit * SECTIONS_PER_NOTE,
				...(prefix === '' ? {} : { key_starts_with: `${prefix}/` }),
				...('path' in to ? { exclude_key_starts_with: to.path } : {}),
			};
			const hits: SemanticHit[] = [];
			for (const collection of [notes, environment.smart_blocks]) {
				for (const { item, score } of (await collection?.entities_vector_adapter.nearest(vector, { ...filter })) ?? []) {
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
