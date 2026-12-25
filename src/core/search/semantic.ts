/** Notes close in meaning to a question or to another note. The index belongs to another plugin, so every hit is checked against the note. */

import { ApiError } from '../../errors.js';
import { requireFeature, type GateContext } from '../features/gate.js';
import { readHeadings } from '../vault/markdown.js';
import { isInside } from '../vault/paths.js';
import type { SemanticHit, SemanticPort, VaultReader } from '../vault/ports.js';
import { revisionOf } from '../vault/revision.js';
import { roundScore } from './matcher.js';
import { snippetAround, SNIPPET_MAX_BYTES } from './text.js';

export interface SemanticItem {
	readonly path: string;
	readonly title: string;
	readonly score: number;
	readonly heading: string | null;
	readonly offset: number;
	readonly snippet?: string;
	readonly stale: boolean;
	readonly updated_at: string;
	readonly revision: string;
}

export interface SemanticRequest {
	readonly query?: string | undefined;
	readonly related_to?: string | undefined;
	readonly path_prefix: string;
	readonly max_results: number;
}

export interface SemanticDependencies {
	readonly semantic: SemanticPort;
	readonly files: VaultReader;
	readonly gate: GateContext;
	readonly yieldToEventLoop: () => Promise<void>;
	/** False when the read budget is used up. */
	readonly charge: () => boolean;
}

export interface SemanticAnswer {
	readonly items: readonly SemanticItem[];
	readonly notes: number;
	readonly unindexed: number;
	readonly reads: number;
	/** The first note left out because the read budget was used up. */
	readonly stoppedAt: string | null;
}

export async function searchSemantic(request: SemanticRequest, deps: SemanticDependencies): Promise<SemanticAnswer> {
	requireFeature('search', deps.gate);
	const query = request.query?.trim() ?? '';
	if ((query === '') === (request.related_to === undefined)) {
		throw new ApiError('INVALID_ARGUMENT', 'Send either query, with some text in it, or related_to.', {
			retryable: false,
			recovery: { action: 'correct_request_parameters', tool: 'search_semantic', parameters: { field: 'query' } },
		});
	}
	const { files } = deps;
	if (request.related_to !== undefined && (await files.getFile(request.related_to)) === null) {
		throw new ApiError('NOTE_NOT_FOUND', `The vault holds no note at ${request.related_to}.`, {
			retryable: false,
			recovery: { action: 'search_text', tool: 'search_text' },
		});
	}
	const { hits, indexed } = await deps.semantic.nearest(
		request.related_to === undefined ? { query } : { path: request.related_to },
		{ prefix: request.path_prefix, limit: request.max_results, yieldToEventLoop: deps.yieldToEventLoop },
	);

	// One hit for each note: its best score, and its closest section, because that says where to look.
	const best = new Map<string, SemanticHit>();
	for (const hit of [...hits].sort((a, b) => b.score - a.score)) {
		const known = best.get(hit.path);
		if (known === undefined || (known.line === null && hit.line !== null)) {
			best.set(hit.path, { ...hit, score: known?.score ?? hit.score });
		}
	}
	const ranked = [...best.values()].sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : 1));

	const items: SemanticItem[] = [];
	let reads = 0;
	let stoppedAt: string | null = null;
	for (const hit of ranked) {
		if (items.length === request.max_results) {
			break;
		}
		const file = await files.getFile(hit.path);
		if (file === null || !isInside(request.path_prefix, hit.path)) {
			continue;
		}
		if (!deps.charge()) {
			stoppedAt = hit.path;
			break;
		}
		const { content, mtime } = await files.read(hit.path);
		reads += 1;
		const stale = hit.indexedMtime !== mtime;
		const offset = stale || hit.line === null ? 0 : lineStart(content, hit.line);
		const heading = readHeadings(content).filter((each) => each.offset <= offset).pop();
		items.push({
			path: hit.path,
			title: file.basename,
			score: roundScore(hit.score),
			heading: stale || hit.line === null ? null : (heading?.text ?? null),
			offset,
			...(stale ? {} : { snippet: snippetAround(content.slice(offset), 0, SNIPPET_MAX_BYTES).text }),
			stale,
			updated_at: new Date(mtime).toISOString(),
			revision: revisionOf(content),
		});
	}

	const listed = (await files.listMarkdownFiles()).filter(({ path }) => isInside(request.path_prefix, path));
	return { items, notes: listed.length, unindexed: listed.filter(({ path }) => !indexed(path)).length, reads, stoppedAt };
}

/** Where a line starts, the first being 1. The end of the text when there are fewer. */
function lineStart(content: string, line: number): number {
	let at = 0;
	for (let left = line - 1; left > 0; left -= 1) {
		const end = content.indexOf('\n', at);
		if (end < 0) {
			return content.length;
		}
		at = end + 1;
	}
	return at;
}
