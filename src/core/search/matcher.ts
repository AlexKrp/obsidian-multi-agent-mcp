/**
 * The lexical matcher port, and the pure matcher that stands in for it.
 *
 * ## Why a port rather than a direct import
 *
 * **Only Obsidian knows what its own query syntax means.** `prepareSimpleSearch`
 * takes a query string and returns a callback over a target string; the space-separated
 * word semantics, the score scale, and the coordinate convention are that function's
 * and are documented nowhere this repository can check. So the core declares the
 * *capability* — "turn a query into a predicate over text" — and
 * `createFallbackMatcher` below supplies the only implementation this build ships. The core
 * imports nothing from `obsidian`, which is what keeps it testable without a running
 * editor; the same trade `DependencyProbe` and `VaultPorts` already make.
 *
 * ## Why the fallback matcher exists
 *
 * Two reasons, and neither is convenience. First, the port needs *something* that is
 * not Obsidian for a test to drive a scan at all, and a hand-written `() => null`
 * would prove nothing about ranking. Second, the contract generator
 * (`src/contract/document.ts`) builds the app with no services, and the MCP adapter
 * will run in the same process as the plugin but not the same runtime assumptions —
 * a matcher that cannot be constructed is a matcher that cannot be tested. So the
 * fallback is a *documented, dependency-free* matcher: every word must appear
 * (Obsidian's own AND semantics) and the score rises with the number of occurrences,
 * saturating at `DENSITY_TARGET` total hits.
 *
 * It is **not** a claim about Obsidian's ranking, and it is not compared against one:
 * `meta.search.provider` says which matcher answered, and a score is only ever
 * compared against another score from the same provider. See REPORTED below.
 *
 * ## Coordinates are untrusted, and that is a known reference-project defect
 *
 * AGENTS.md, "Do not repeat": "Search match coordinates can be negative and can
 * attribute filename hits as content matches." Both are refused here at the only place
 * that can refuse them. `positionsFromRanges` drops a coordinate that is negative,
 * fractional, or not a number, and a range whose end precedes its start; it never
 * reports a position that does not exist, so a snippet can never be cut from one.
 *
 * ## REPORTED — where this and docs/internal/search.md disagree
 *
 * - **`score` is not a 0–1 scale this API can promise.** docs/internal/search.md's example
 *   shows `"score": 0.91`. `obsidian.d.ts` declares `SearchResult.score` as a
 *   `number` and says nothing about its range, and `prepareSimpleSearch` is
 *   closed-source. The Obsidian matcher therefore **passes Obsidian's own score
 *   through**, rounded, rather than normalising it into a range it cannot verify —
 *   normalising would invent a ceiling and could invert a ranking. The fallback
 *   matcher's scale (0.5–1.0, saturating) is documented above. Neither is 0–1 in
 *   general, and the response says which matcher produced the numbers.
 * - **`positions` are offsets into the exact string handed to `match()`.** Not
 *   offsets into the body, not line/column pairs, not byte offsets. That is the only
 *   coordinate space a caller can use without reconstructing an index.
 * - **An empty query matches nothing.** Not everything. `searchText` refuses an empty
 *   query with `INVALID_ARGUMENT` before this module is reached, so the behaviour
 *   here exists for a caller that bypassed that check, and "matches nothing" is the
 *   safe direction for it.
 */

import { splitFrontMatter } from '../vault/markdown.js';

/* ------------------------------------------------------------------------- *
 * The port
 * ------------------------------------------------------------------------- */

/**
 * One match, as this API publishes it.
 *
 * `score` is the matcher provider's own scale, rounded to `SCORE_DECIMALS` so that two
 * identical requests serialise identically. `positions` is a bounded, ascending,
 * de-duplicated list of character offsets into the text that was matched. The snippet
 * is cut around `best`, or `positions[0]` from a matcher that does not say.
 */
export interface Match {
	readonly score: number;
	readonly positions: readonly number[];
	/** Where the longest word or phrase is, below the properties when it is there: the place worth showing. */
	readonly best?: number;
}

/**
 * The capability the scan needs: turn a query into a predicate over text.
 *
 * A factory rather than a `search(query, text)` method because `prepareSimpleSearch`
 * is a factory, and because a query is compiled once and applied to thousands of
 * candidates: building the predicate per file would repeat the one piece of work
 * Obsidian offers to hoist.
 *
 * The returned predicate returns `null` for "this text does not match", never a zero
 * score. A caller cannot tell a zero score from a real one, and `null` is the only
 * answer that cannot be mistaken for a match.
 */
export interface TextMatcher {
	match(query: string): (text: string) => Match | null;
}

/**
 * A `[from, to]` range, which is what `SearchMatches` is declared as in
 * `obsidian.d.ts` (`type SearchMatchPart = [number, number]`, "Represents a text range
 * [from offset, to offset]").
 *
 * Declared structurally rather than imported so the conversion stays in core and can
 * be tested without a runtime. Obsidian's own `prepareSimpleSearch` returns a compatible
 * shape and is the natural implementation if that plugin's semantics are ever wanted —
 * `docs/internal/audit-obsidian-api.md` OBS-API-005 recorded the adapter that did it, and it was
 * deleted with the rest of the unreachable adapter.
 */
export type MatchRange = readonly [number, number];

/* ------------------------------------------------------------------------- *
 * Constants
 * ------------------------------------------------------------------------- */

/**
 * Most match positions one result publishes.
 *
 * The scan reads every candidate file in full; publishing every offset of every hit
 * would let one repetitive note dominate the response. Eight is enough for a caller to
 * see where the terms are, and the snippet is cut around the first of them regardless.
 */
export const MAX_MATCH_POSITIONS = 8;

/** Decimal places scores are rounded to. Reproducibility over precision. */
const SCORE_DECIMALS = 6;

/** Every score this API publishes has at most this many decimal places. */
const SCORE_SCALE = 10 ** SCORE_DECIMALS;

/** A score below this floor for the fallback matcher: one occurrence and no more. */
const DENSITY_FLOOR = 0.5;

/** Occurrences at which the fallback matcher's score saturates at 1. */
const DENSITY_TARGET = 10;

/* ------------------------------------------------------------------------- *
 * Narrowing what a provider returned
 * ------------------------------------------------------------------------- */

/**
 * Round a provider score.
 *
 * Rounding is for reproducibility, not tidiness: two identical requests must produce
 * byte-identical responses, and a provider that computes a score by accumulating
 * float arithmetic can differ in the last bit between two runs over identical input.
 * Six places is far below any difference an agent could act on and far above the noise.
 */
export function roundScore(score: number): number {
	if (!Number.isFinite(score)) {
		return 0;
	}
	return Math.round(score * SCORE_SCALE) / SCORE_SCALE;
}

/**
 * The usable start offsets of a provider's match ranges, ascending and bounded.
 *
 * Every coordinate is treated as untrusted:
 *
 * - a part that is not a two-element array of finite numbers is skipped, because a
 *   malformed range must not become a coordinate;
 * - a negative or fractional offset is skipped, which is the reference project's
 *   "match coordinates can be negative" defect refused at its only source;
 * - a range whose end precedes its start is skipped rather than having its ends
 *   swapped, because a swap invents a range the provider did not report;
 * - the list is de-duplicated and sorted ascending, so `positions[0]` is the earliest
 *   hit in the text, which is what the snippet needs;
 * - it is truncated to `max`, and `max` itself is clamped so a caller cannot ask for
 *   an unbounded list.
 *
 * An empty list is a legitimate answer: a provider that scores a match without
 * reporting coordinates still matched, and the caller gets a result with no position
 * rather than a wrong one.
 */
export function positionsFromRanges(
	ranges: readonly MatchRange[],
	max: number = MAX_MATCH_POSITIONS,
): readonly number[] {
	const limit = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : MAX_MATCH_POSITIONS;
	if (limit === 0) {
		return [];
	}

	const seen = new Set<number>();
	for (const range of ranges) {
		if (!Array.isArray(range)) {
			continue;
		}
		const from: unknown = range[0];
		const to: unknown = range[1];
		if (typeof from !== 'number' || typeof to !== 'number') {
			continue;
		}
		if (!Number.isInteger(from) || from < 0) {
			continue;
		}
		if (!Number.isInteger(to) || to < from) {
			continue;
		}
		seen.add(from);
	}

	return Object.freeze([...seen].sort((left, right) => left - right).slice(0, limit));
}

/**
 * Convert one provider result into this API's `Match`, or `null` when it is unusable.
 *
 * The single place a `SearchResult` becomes a contract value, so the two defences it
 * applies cannot be applied in one implementation and forgotten in the other: a score
 * that is not a finite number is a provider that did not score the match, and
 * reporting `0` for it would put a real result at the bottom of a ranking for a
 * reason the response could not name.
 */
export function matchOf(score: number, ranges: readonly MatchRange[]): Match | null {
	if (typeof score !== 'number' || !Number.isFinite(score)) {
		return null;
	}
	return Object.freeze({ score: roundScore(score), positions: positionsFromRanges(ranges) });
}

/* ------------------------------------------------------------------------- *
 * The fallback matcher
 * ------------------------------------------------------------------------- */

/** Whitespace runs, which is how a query is split into words. */
const WHITESPACE = /\s+/;

const HAS_NON_ASCII = /[^\0-\x7f]/;
const ACCENTS = /([\p{Script=Latin}\p{Script=Greek}])\p{M}+/gu;

/**
 * Text as it is compared: lower case, with no accents on Latin and Greek letters.
 *
 * `prepareSimpleSearch` ignores the same accents since Obsidian 1.15.0. It also makes the two ways
 * of storing an accent, as one character or as two, equal in every script.
 */
export function folded(text: string): string {
	return (
		HAS_NON_ASCII.test(text) ? text.normalize('NFD').replace(ACCENTS, '$1').normalize('NFC') : text
	).toLowerCase();
}

/** Where ascending positions in `folded(text)` are in `text` itself, whose length can differ. */
function positionsInText(text: string, positions: readonly number[]): readonly number[] {
	if (!HAS_NON_ASCII.test(text)) {
		return positions;
	}
	const found: number[] = [];
	let wordStart = 0;
	let foldedStart = 0;
	// Word by word, so a long note is folded once and not once per step of the search below.
	for (const word of text.split(/\s/)) {
		if (found.length === positions.length) {
			break;
		}
		const foldedEnd = foldedStart + folded(word).length;
		for (let at = positions[found.length]; at !== undefined && at <= foldedEnd; at = positions[found.length]) {
			// The longest start of the word that folds to no more than the text before the match.
			let low = 0;
			let high = word.length;
			while (low < high) {
				const middle = Math.ceil((low + high) / 2);
				if (folded(word.slice(0, middle)).length <= at - foldedStart) {
					low = middle;
				} else {
					high = middle - 1;
				}
			}
			found.push(wordStart + low);
		}
		wordStart += word.length + 1;
		foldedStart = foldedEnd + 1;
	}
	return found;
}

/** Words in double quotes. The first quote starts a word, so the inch mark in `5" pipe` starts nothing. */
const QUOTED = /(?<!\S)"([^"]*[^"\s][^"]*)"/g;

/**
 * The words and phrases of a query, trimmed and folded, de-duplicated. A phrase is a term with spaces in it.
 *
 * De-duplicated because a repeated word cannot change an AND search: `plan plan` and
 * `plan` select the same notes, and treating the second copy as a separate term would
 * make `density` differ between two queries a human would call the same.
 */
export function queryTerms(query: string): readonly string[] {
	const seen = new Set<string>();
	const terms: string[] = [];
	const text = folded(query);
	const phrases = [...text.matchAll(QUOTED)].map(([, inside = '']) => inside.trim().split(WHITESPACE).join(' '));
	for (const word of [...phrases, ...text.replace(QUOTED, ' ').split(WHITESPACE)]) {
		if (word.length === 0 || seen.has(word)) {
			continue;
		}
		seen.add(word);
		terms.push(word);
	}
	return Object.freeze(terms);
}

/** Where a term is in a folded text, from a position on, or -1. */
type Finder = (haystack: string, from: number) => number;

/** Many notes are wrapped, so between the words of a phrase any run of spaces and line breaks will do. */
function finderOf(term: string): Finder {
	if (!term.includes(' ')) {
		return (haystack, from) => haystack.indexOf(term, from);
	}
	const words = term.split(' ').map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
	const pattern = new RegExp(words.join('\\s+'), 'g');
	return (haystack, from) => {
		pattern.lastIndex = from;
		return pattern.exec(haystack)?.index ?? -1;
	};
}

/** Count non-overlapping occurrences of a term of this length, starting the scan at `from`. */
function countOccurrences(haystack: string, find: Finder, length: number, from: number): number {
	let found = 0;
	for (let at = find(haystack, from); at >= 0; at = find(haystack, at + length)) {
		found += 1;
	}
	return found;
}

/** The first hit below the properties, or the first one when they hold the only ones. */
function bestPosition(text: string, haystack: string, find: Finder): number {
	const below = find(haystack, folded(text.slice(0, splitFrontMatter(text).bodyOffset)).length);
	return below < 0 ? find(haystack, 0) : below;
}

/**
 * A dependency-free matcher: every word must appear, score rises with occurrences.
 *
 * ## The AND semantics, stated
 *
 * A text missing any one of the query's words or quoted phrases is **not** a match. That is Obsidian's
 * own simple-search behaviour — `obsidian.d.ts` describes the argument as "the
 * space-separated words" — and it is the behaviour an agent expects from a search box:
 * narrowing, not widening. A fallback that ORed its terms would return a strictly
 * larger set than the same query returns against Obsidian, and the difference would
 * look like a bug in this API rather than in the fallback.
 *
 * ## The score, and what it is not
 *
 * `DENSITY_FLOOR + (1 - DENSITY_FLOOR) * min(1, hits / DENSITY_TARGET)`, so a note
 * containing each word once scores `0.55` and one containing ten occurrences in total
 * scores `1`. Saturation is deliberate: without it a 20,000-word note that repeats one
 * term outranks a focused note on any density measure, and the extra occurrences cost
 * nothing to count but tell the caller little.
 *
 * It is not Obsidian's score, and the two are never compared. `meta.search.provider`
 * names the matcher, and a caller that mixes scores from two providers is mixing two
 * scales — which is exactly the "lexical presented as semantic" confusion
 * docs/internal/search.md's rule exists to prevent, one level down.
 *
 * ## Case folding is `toLowerCase`, not full Unicode case folding
 *
 * Case-insensitive substring matching over `folded()` handles the ASCII and the
 * common Latin cases correctly. It does not implement locale-sensitive matching, and
 * a Turkish `İ` will not fold the way a Turkish locale would. That is stated rather
 * than patched: a full case-folding table would have to be a runtime dependency, and
 * `docs/internal/tooling.md`'s rule is that a dependency arrives with its decision recorded in
 * `docs/internal/open-decisions.md`. The Obsidian matcher has no such caveat.
 *
 * ## What is searched
 *
 * The whole string, frontmatter included — which is what Obsidian does. A term that
 * appears only in a properties block therefore matches, and only then does the snippet show YAML.
 */
export function createFallbackMatcher(): TextMatcher {
	return {
		match(query: string): (text: string) => Match | null {
			const terms = queryTerms(query).map((term) => ({ length: term.length, find: finderOf(term) }));
			const longest = terms.reduce((best, term) => (term.length > best.length ? term : best), terms[0] ?? { length: 0, find: () => -1 });

			// An empty query is refused by `searchText`, so reaching here means a caller
			// bypassed it. Matching everything would be the hostile answer: it turns a
			// malformed query into the most expensive request this API serves.
			if (terms.length === 0) {
				return () => null;
			}

			return (text: string): Match | null => {
				const haystack = folded(text);
				const positions: number[] = [];
				let hits = 0;

				for (const { find, length } of terms) {
					const first = find(haystack, 0);
					if (first < 0) {
						// AND semantics: one absent word fails the whole match.
						return null;
					}
					hits += countOccurrences(haystack, find, length, first);
					positions.push(first);
				}

				positions.sort((left, right) => left - right);
				const density =
					DENSITY_FLOOR + (1 - DENSITY_FLOOR) * Math.min(1, hits / DENSITY_TARGET);

				return Object.freeze({
					score: roundScore(density),
					positions: Object.freeze(positionsInText(text, positions.slice(0, MAX_MATCH_POSITIONS))),
					best: positionsInText(text, [bestPosition(text, haystack, longest.find)])[0] ?? 0,
				});
			};
		},
	};
}
