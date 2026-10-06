/**
 * Advisory text: the channel for facts a caller must know and cannot derive from the payload.
 *
 * ## Why this module exists
 *
 * `GET /v1/note` was the first route with anything to say in `meta.warnings`, and it grew one
 * function for all of it. `POST /v1/context` then arrived and needed **one** of those sentences —
 * the frontmatter ones — while having neither of the other two conditions.
 *
 * That produced the shape this file exists to undo: context called `advisoryWarnings` from the note
 * route and passed `inboundIncomplete: false, unrepresentableProperties: 0`. Those were not neutral
 * placeholders. **The context assembler already reports both conditions itself**, with its own
 * omissions and its own wording (`src/core/context/service.ts:635` for the truncated inbound walk,
 * and again for an over-large outbound side), so passing `false` was a false statement in the input
 * to a function whose entire purpose is telling the truth. And `unrepresentableProperties: 0`
 * described a narrowing pass context does not perform — it returns `Record<string, unknown>` raw,
 * where `GET /v1/note` counts values it could not represent.
 *
 * So each route now renders only what it measured.
 *
 * ## One renderer per warning, which is the point
 *
 * `src/core/context/service.ts:452` returns frontmatter warnings as **ids rather than prose**, and
 * says why: "two renderings of one warning is one more thing to keep in step." The fix keeps that
 * promise rather than trading it for convenience — `frontMatterWarnings` is the single place that
 * turns an id into a sentence, and both routes call it.
 *
 * The two note-specific conditions stay in `note-read.ts`, where they are actually measured. Moving
 * them here would have made this module the place to pass facts a caller had not measured, which is
 * the defect being fixed.
 */

import type { FrontMatterWarning } from '../../core/vault/markdown.js';

/**
 * The frontmatter warnings, said in sentences an agent can act on.
 *
 * **Exported because `POST /v1/context` reads frontmatter too.** It has the same ids from the same
 * parser, so it gets the same sentences — not a second copy of them, which is the thing to avoid.
 *
 * One line per warning, in the order the ids are given. The order is the parser's, not sorted:
 * `unterminated` explains why a block exists at all, so reading it after `unparseable` would
 * explain the consequence before its cause.
 */
export function frontMatterWarnings(warnings: readonly FrontMatterWarning[]): readonly string[] {
	return Object.freeze(warnings.map(frontMatterWarningText));
}

/** One frontmatter warning, said in a sentence an agent can act on. */
function frontMatterWarningText(warning: FrontMatterWarning): string {
	switch (warning) {
		case 'unterminated':
			return 'A properties block opened with --- and never closed, so the whole note was read as body.';
		case 'not_a_mapping':
			return 'The properties block is valid YAML but not a key: value mapping, so no properties were read.';
		case 'unparseable':
			return 'The properties block is not valid YAML. Readable top-level scalar pairs were salvaged and the rest was skipped.';
	}
}