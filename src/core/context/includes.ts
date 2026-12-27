/**
 * The `include` vocabulary for `POST /v1/context`.
 *
 * ## Why this is its own module
 *
 * It is here because the journal port needs it, and putting the port where the journal is
 * means `core/journal.ts` must be able to name `ContextInclude` without importing
 * `core/context/service.ts` — which is the assembler, a *consumer* of the port.
 *
 * The dependency that forced this was invisible while the port sat beside its use:
 *
 * ```text
 * service.ts  ──imports──▶  journal.ts      (needs ChangeJournal)
 * journal.ts  ──imports──▶  service.ts      (needs the ContextJournal port)
 * ```
 *
 * A port belongs to its **implementation** — the consumer holds the interface, the
 * implementation conforms to it. `journal.ts` holds `ChangeJournal implements ContextJournal`,
 * so it should own `ContextJournal` too. Doing that leaves this cycle, because
 * `ContextReadRecord.include` is a `ContextInclude`:
 *
 * ```text
 * service.ts  ──imports──▶  journal.ts      (ChangeJournal, and now the port)
 * journal.ts  ──imports──▶  service.ts      (ContextInclude)
 * ```
 *
 * …with the arrow simply reversed. The vocabulary is the shared fact both sides need, and it is
 * a fact about the **contract** rather than about assembly, so it lives in its own module and
 * neither side imports the other.
 *
 * Two precedents, both the same shape: `core/vault/ports.ts` holds `VaultPorts`, and
 * `core/dependencies.ts` holds `DependencyProbe` — a port and its shared vocabulary, with the
 * implementation beside them.
 *
 * ## Nothing here imports `obsidian`
 *
 * So the whole module is testable without a runtime, like the rest of `core/`.
 */

import { ApiError } from '../../errors.js';

/**
 * Every `include` value `POST /v1/context` accepts.
 *
 * The full vocabulary docs/internal/context-retrieval.md names, including `similar`. Declaring the
 * value here is what lets a caller that sends it get a typed, actionable refusal instead of
 * `INVALID_ARGUMENT` for something the contract itself lists — and it is what makes the
 * addition of semantic expansion purely additive, with no new vocabulary for an agent to
 * learn.
 */
export const CONTEXT_INCLUDE_VALUES = [
	'content',
	'properties',
	'headings',
	'links',
	'neighbours',
	'similar',
] as const;

export type ContextInclude = (typeof CONTEXT_INCLUDE_VALUES)[number];

/**
 * The includes this build assembles.
 *
 * `satisfies readonly ContextInclude[]` rather than a plain `as const` list, so removing a
 * value from the contract vocabulary is a compile error here instead of a silent divergence.
 */
export const SERVED_CONTEXT_INCLUDES = [
	'content',
	'properties',
	'headings',
	'links',
	'neighbours',
] as const satisfies readonly ContextInclude[];

/** The accepted set as prose, for a schema description and a refusal message. */
export const ACCEPTED_CONTEXT_INCLUDES = CONTEXT_INCLUDE_VALUES.join(', ');

/** The served set as prose, so a refusal says what the caller *can* have. */
export const SERVED_CONTEXT_INCLUDES_TEXT = SERVED_CONTEXT_INCLUDES.join(', ');

const INCLUDE_SET: ReadonlySet<string> = new Set<string>(CONTEXT_INCLUDE_VALUES);

/** Whether a caller-supplied value is one this endpoint's vocabulary names. */
export function isContextInclude(value: string): value is ContextInclude {
	return INCLUDE_SET.has(value);
}

/**
 * Narrow a caller's `include` to the closed vocabulary, de-duplicated and in vocabulary
 * order.
 *
 * De-duplicated because a caller sending `["content", "content"]` must not be charged twice
 * for one part, and ordered by the vocabulary rather than by the request so two requests
 * asking the same thing produce the same bundle.
 *
 * **The rejected value is not echoed.** It is caller-supplied and unbounded, and
 * docs/internal/security.md forbids replaying one into whichever transcript or log the response lands
 * in — while telling the agent nothing it does not already know, since it sent the value.
 *
 * @throws ApiError `INVALID_ARGUMENT` naming the accepted set in `recovery.parameters`.
 */
export function requireContextIncludes(requested: readonly string[]): readonly ContextInclude[] {
	const chosen = new Set<ContextInclude>();
	for (const value of requested) {
		if (!isContextInclude(value)) {
			throw new ApiError('INVALID_ARGUMENT', `include accepts ${ACCEPTED_CONTEXT_INCLUDES}, and nothing else.`, {
				retryable: false,
				recovery: {
					action: 'correct_request_parameters',
					parameters: { parameter: 'include', accepted: [...CONTEXT_INCLUDE_VALUES] },
				},
				details: { parameter: 'include', accepted: [...CONTEXT_INCLUDE_VALUES] },
			});
		}
		chosen.add(value);
	}
	return CONTEXT_INCLUDE_VALUES.filter((value) => chosen.has(value));
}