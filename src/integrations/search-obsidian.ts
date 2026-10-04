/**
 * The Obsidian-backed lexical matcher.
 *
 * Everything under `src/core/` imports nothing from `obsidian`, which is what makes the core
 * testable without a running editor. This module is the boundary: the one place allowed to
 * name `prepareSimpleSearch`, and it does so on behalf of the `TextMatcher` port
 * `src/core/search/matcher.ts` declares. The precedent is `DependencyProbe`, and
 * `obsidian-path.ts` and `obsidian-vault.ts` in this same directory.
 *
 * ## What only Obsidian can answer
 *
 * **What its own query syntax means.** `prepareSimpleSearch` takes a query string and returns a
 * callback over a target string, and `obsidian.d.ts` describes the argument only as "the
 * space-separated words". Whether a query is an AND or an OR, how a score is scaled, and
 * whether the coordinates in `SearchMatches` are offsets or lengths are all properties of a
 * closed-source function. Predicting them in core would mean a ranking this project cannot
 * verify and cannot reproduce, so the core asks for a *capability* and this file supplies the
 * one implementation that can be right.
 *
 * ## The conversion, and where each defence lives
 *
 * `SearchResult` is converted to this API's `Match` by `matchOf` in **core**, not here. That
 * is deliberate: the conversion has to refuse a score that is not a number and coordinates that
 * are negative, fractional, or inverted — the reference project's "Search match coordinates
 * can be negative" defect (AGENTS.md, "Do not repeat") — and a refusal that lives in an adapter
 * is a refusal nothing can unit test. Here it is one call and one import.
 *
 * ## What is *not* delegated
 *
 * **The score's scale.** It is passed through, rounded to six places, and not normalised into
 * 0–1. REPORTED: docs/search.md's example item shows `"score": 0.91`, and
 * `obsidian.d.ts` declares `SearchResult.score` as a bare `number` with no documented range.
 * Normalising it would mean inventing a ceiling, and a wrong ceiling inverts a ranking rather
 * than merely rescaling it — the one failure mode a search endpoint cannot have. A score is
 * therefore comparable only against another score from the same matcher, which is what
 * `meta.search.provider` is for.
 *
 * ## A fresh callback per query, never per file
 *
 * `prepareSimpleSearch` is a factory: preparing once and applying thousands of times is the
 * whole reason it exists, and the scan in `src/core/search/text.ts` compiles the query once per
 * request for that reason. A matcher that rebuilt it per candidate would be correct and would
 * also throw away the only optimisation the Obsidian API offers.
 *
 * Every import here is a **value** import, because `prepareSimpleSearch` is a function to call.
 * That makes this the one module in `src/integrations/` that cannot be exercised without an
 * Obsidian runtime, which is precisely why the port exists and why
 * `src/core/search/matcher.ts` ships a pure fallback matcher the tests drive instead.
 *
 * **Unverified against a real Obsidian.** `prepareSimpleSearch` carries only an `@public` tag
 * and no `@since`, so neither the linter nor the type system can confirm anything about it, and
 * `docs/tooling.md` records its floor by hand. See `docs/open-decisions.md`.
 */

import { prepareSimpleSearch } from 'obsidian';

import { matchOf, type Match, type MatchRange, type TextMatcher } from '../core/search/matcher.js';

/**
 * Build the matcher over Obsidian's `prepareSimpleSearch`.
 *
 * Typed as `TextMatcher` rather than as Obsidian's own signature so that **the core's
 * contract is the one being satisfied**. If Obsidian's signature changes — a `SearchResult` with
 * a third field, a second argument — this is the single line that fails to compile, rather than
 * a scan in core discovering it at runtime.
 *
 * The returned callback is the provider's own function, wrapped rather than replaced: it
 * decides what a match is and this wrapper only translates the answer into a `Match`.
 */
export function createObsidianMatcher(): TextMatcher {
	return {
		match(query: string): (text: string) => Match | null {
			const find = prepareSimpleSearch(query);

			return (text: string): Match | null => {
				const result = find(text);
				if (result === null) {
					// `null` rather than a zero score: a caller must be able to tell "did not
					// match" from "matched with a low score", and only `null` cannot be mistaken
					// for the latter.
					return null;
				}
				// `SearchMatches` is declared `SearchMatchPart[]`, and `SearchMatchPart` is
				// declared `[number, number]` — "a text range [from offset, to offset]". The
				// structural `MatchRange` is what the core reasons about, so the assertion is
				// here, at the boundary, where a change in Obsidian's declaration surfaces.
				const ranges: readonly MatchRange[] = result.matches;
				return matchOf(result.score, ranges);
			};
		},
	};
}

/**
 * The query syntax this matcher accepts, for an agent that has to construct one.
 *
 * Published rather than left to be inferred, because the answer is the whole of the capability
 * and it is not written down anywhere this project can check. Kept as a function rather than a
 * constant because a caller serving `GET /v1/capabilities` will want it alongside the other
 * published limits, and a constant is one more thing to keep in step.
 */
export function obsidianQuerySyntax(): string {
	return (
		'Space-separated words. Obsidian requires every word to be present, so this is an ' +
		'narrowing search rather than a union. Scoring and match coordinates are Obsidian\'s ' +
		'own and are not comparable with another provider\'s scores.'
	);
}
