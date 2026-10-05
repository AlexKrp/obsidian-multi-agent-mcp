/**
 * Context assembly — the service behind `POST /v1/context`.
 *
 * One note, its structure, its link graph, and its **first-hop** neighbours, in a
 * byte-budgeted bundle with every omission named. See docs/context-retrieval.md for
 * the contract and docs/api-contract.md for the envelope this result is handed to.
 *
 * ## Why this lives in core, and what it deliberately does not do
 *
 * A client that assembles context itself spends three to five round trips per note and
 * grows without bound as it follows links, and — worse — it stops when it hits a limit
 * without being able to say what it never fetched, so the agent reports a partial picture
 * as a complete one. Moving the assembly here puts the budget and the omission list in one
 * place. It is core because MCP serves the same bundle (docs/architecture.md): if the
 * assembly lived in an HTTP route, the two adapters would drift, and rule 5 of AGENTS.md's
 * core + N model requires the *enforcement* to be in the service layer so they cannot
 * disagree about whether the feature is on.
 *
 * This module imports nothing from `obsidian` and nothing from an adapter. Every vault
 * access goes through `VaultPorts` (src/core/vault/ports.ts), the budget is core's, the
 * clock is injected, and the result is a plain value the transport serialises.
 *
 * ## Three rules that shape everything below
 *
 * 1. **Everything is opt-in.** `include` is a closed vocabulary and an empty list is
 *    legal, so a caller pays only for what it asks for. The smallest legal bundle is
 *    `{ path, revision }` — the identity of the note and nothing else, because an agent
 *    holding a bundle about the wrong revision has to be able to say so before spending
 *    anything on it.
 * 2. **Structure and content come from one revision.** The bytes are read **once** and
 *    `revisionOf`, `parseNote`, `readOutboundLinks`, and every neighbour excerpt are
 *    derived from that one string (docs/concurrency.md, "Snapshot consistency"; the same
 *    discipline `snapshotOf` enforces for the note routes). `StructureReader.getStructure`
 *    is deliberately not called: a response whose properties came from the cache and whose
 *    content came from disk describes a note that never existed.
 * 3. **Nothing is dropped silently.** Every candidate that is not returned appears in
 *    `omitted` with one of the eight reasons in `OMISSION_REASONS`, and `omitted` is
 *    *itself* bounded — see "Omission budget" below, because an omission list that can
 *    exceed the byte ceiling would be the same defect one level up.
 *
 * ## The one cache-backed part, and how it declares itself
 *
 * `graph` and the neighbour candidate list come from `StructureReader.linkSnapshot()`,
 * which is Obsidian's eventually-consistent link index. docs/concurrency.md permits
 * exactly this ("The cache serves pre-filtering and graph queries"), because the
 * whole-vault view is the point and the vault does not change mid-request in any way this
 * API controls. The block carries `source: "metadata_cache"` for the same reason the note
 * routes' `links` block does: an agent owed a snapshot guarantee has to be able to see
 * which part of a response the guarantee covers. Everything else in the bundle is derived
 * from bytes read for this response.
 *
 * ## `purpose` is declared, recorded, and inert
 *
 * docs/context-retrieval.md: "`purpose` is declared and journalled. It does not change
 * retrieval today; it exists so the reason for a fetch is auditable, and so the bundle can
 * be shaped differently later without the caller learning a new endpoint."
 *
 * Nothing in this module branches on it. That is the whole point: a parameter that silently
 * reorders or reweights retrieval is a behaviour change with no contract, and an agent would
 * have to reverse-engineer which purposes buy which answers. `requirePurpose` validates it
 * is present and bounded, `ContextJournal` records it, and the retrieval path below does not
 * see it. Two requests differing only in `purpose` produce byte-identical bundles, which
 * `tests/unit/context.test.ts` asserts.
 *
 * ## Neighbour selection is bounded, first-hop only, and never recursive
 *
 * **Do not add a `depth` parameter.** The temptation is real and the answer is no: this
 * API does not ingest the vault transitively. Depth 2 over a vault with a 50-link fan-out
 * is 2,500 file reads on the single event loop the user is typing in, from one request, and
 * the byte ceiling cannot prevent it because each individual neighbour is small. A caller
 * that wants the second hop asks for it as a second request, with its own budget, its own
 * `request_id`, and its own omission list. `depth_limit` is in `OMISSION_REASONS` and this
 * module never produces it: there is no depth to exceed.
 *
 * The selection itself is bounded four ways, all of them the caller's `max_items`:
 * indexed source rows the inbound walk may visit, candidates considered per side, and
 * neighbours returned. Nothing here walks the index without a ceiling.
 *
 * ## `similar` is declared and not served
 *
 * The vocabulary in docs/context-retrieval.md is `content`, `properties`, `headings`,
 * `links`, `neighbours`, "and later `similar`". So `similar` is in
 * `CONTEXT_INCLUDE_VALUES` — a caller that sends it must not meet `INVALID_ARGUMENT` for a
 * value the contract itself names — but nothing assembles it, and asking for it is a typed
 * refusal rather than a silently absent list (rule 3 of the core + N model: never a partial
 * result). Two conditions, two answers: `search` switched off is `FEATURE_DISABLED` naming
 * the toggle that fixes it, and `search` switched on in a build with no semantic expansion
 * is `OPERATION_NOT_FOUND`. The docs' "gated by the `search` feature toggle" is the first
 * half of that only, and the difference is REPORTED in the module header.
 *
 * ## Omission budget — why `omitted` is itself bounded
 *
 * `OmittedItem` is per-path, and a note with 5,000 inbound links has 5,000 candidates.
 * Naming all of them would produce a larger response than the budget it is reporting, which
 * is the same failure one level up. So the candidate set is bounded *before* any neighbour is
 * named: the strongest `max_items` candidates per side are considered, and a side that had
 * more is declared once, against the note itself, with `relation: "outbound"` or
 * `relation: "inbound"` — the exact declaration the note routes already use for an inbound
 * walk that did not finish (`linkCountsFor`). Within the considered set every candidate is
 * either returned or named individually, so nothing is dropped unsaid; the count of
 * individual names is bounded by `max_items` plus one per clipped excerpt.
 *
 * ## The gate
 *
 * `requireFeature('context', …)` is called: the toggle must be on, and so must every plugin
 * the feature declares. Both adapters answer identically because the check is here, in core,
 * rather than in either adapter.
 *
 * This file previously called only `assertFeatureEnabled`, as a documented workaround for the
 * registry declaring `context.dependencies = ['smart-connections']` — a dependency that would
 * have made context assembly unavailable in exactly the zero-plugin configuration
 * docs/context-retrieval.md says the endpoint serves. **The registry has since been corrected
 * to declare no dependencies**, so the whole-feature gate applies and the workaround is gone.
 *
 * The `search` toggle is checked separately, and only for `similar`: see `assertServed`.
 *
 * ## REPORTED — the places this file and its neighbours disagree
 *
 * - **`omitted` and `truncated` live in `meta`, not in `data`.** docs/context-retrieval.md
 *   shows `omitted` inside `data`; docs/api-contract.md — the document that defines the
 *   envelope and the one `task contract:check` reads — puts it in `meta`. This follows
 *   api-contract.md, which is also what `buildContentMeta` requires, and the reason is
 *   structural rather than editorial: `ContentEnvelope` cannot be built without `truncated`,
 *   `returned_bytes`, `budget`, and `omitted`, so a bundle that carried its own omissions
 *   would be a second, weaker account of the same facts. docs/context-retrieval.md's example
 *   has been corrected to match.
 * - **The per-neighbour `truncated` is published as `excerpt_truncated`.** One response
 *   would otherwise carry `meta.truncated` (something was not returned) and
 *   `neighbours[].truncated` (this item's text was cut) — the same word meaning two different
 *   things in one body, which is how a reader comes to trust the wrong one. The rename is
 *   additive for the doc's example and is the route schema's to declare.
 * - **No cursor.** api-contract.md's "Pagination, limits, and truncation" offers
 *   `max_bytes`, `max_items`, and `cursor` to every content-bearing operation, but
 *   docs/context-retrieval.md specifies no cursor for this endpoint, and a cursor over a
 *   strength-and-recency ordering would be a position in a set that changes as the vault
 *   does. Everything not returned is named instead, and the ordering is total
 *   (`compareCandidates` breaks every tie on path), so a caller can predict which
 *   neighbours a larger budget would add. `src/core/cursor.ts` is not used.
 * - **`mutual` is a third relation.** docs/context-retrieval.md's neighbour example carries
 *   `"relation": "outbound"` with `OmittedItem.relation` documented as `inbound | outbound |
 *   similar`. A note that links to a neighbour *and* is linked back by it is the ordinary
 *   case in an Obsidian vault, and labelling that `outbound` reports a half-truth an agent
 *   would act on. `ContextRelation` therefore has three values, and strength for a mutual
 *   pair is the sum of both directions.
 * - **Three small twins of adapter helpers.** `requireWithinByteCeiling`, `takePart`, and
 *   `ContextHeading` restate what `src/adapters/http/routes/note-read.ts` declares, because
 *   core cannot import an adapter and this file is not the adapter's to change. They are
 *   reported rather than hidden: they should move into core once that module is refactored,
 *   and until then a change to one is a change to the other.
 * - **`properties` values are `unknown` here, narrowed at the transport boundary.** The same
 *   split the note routes use: core parses, the adapter projects to its wire schema, and the
 *   narrowers in `ports.ts` are the single policy. Narrowing only ever *shrinks* a value —
 *   a `Date` becomes `null` rather than an ISO string the author never wrote — so the bytes
 *   charged here are an upper bound on the bytes serialised, which is the safe direction for
 *   a ceiling.
 */

/* ------------------------------------------------------------------------- *
 * Vocabulary
 * ------------------------------------------------------------------------- */

import { ApiError } from '../../types.js';
import {
	blockingReasons,
	budgetReport,
	createBudget,
	omitted,
	spend,
	type Budget,
	type BudgetOmissionReason,
	type BudgetReport,
	type OmittedItem,
} from '../budget.js';
import { assertFeatureEnabled, requireFeature, type GateContext } from '../features/gate.js';
import type { JournalActor } from '../journal.js';
import { MAX_BYTES_PER_RESPONSE } from '../limits.js';
import type { AbortReason } from '../ratelimit.js';
import { parseNote, type FrontMatterWarning, type ParsedNote } from '../vault/markdown.js';
import {
	linkedSources,
	linksFrom,
	type FileSnapshot,
	type LinkSnapshot,
	type VaultPorts,
} from '../vault/ports.js';
import { revisionOf } from '../vault/revision.js';

/**
 * Every `include` value `POST /v1/context` accepts.
 *
 * The full vocabulary docs/context-retrieval.md names, including `similar`. Declaring the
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
 * docs/security.md forbids replaying one into whichever transcript or log the response lands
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

/**
 * The largest `purpose` this endpoint records.
 *
 * Bounded because the value is journalled, and `JournalEntry.detail` is documented as
 * "Free-form, bounded": an unbounded agent-supplied string in an append-only record is a
 * slow leak in a plugin that runs for months. 512 characters is several sentences, which is
 * more than "why did you fetch this" needs, and the cost of the ceiling is a caller that
 * wants to write an essay getting one typed refusal.
 */
export const PURPOSE_MAX_CHARS = 512;

/**
 * Validate `purpose` and return it trimmed.
 *
 * Required rather than optional: docs/context-retrieval.md states it in the request body and
 * its whole purpose is auditability, which an absent value defeats. An empty or
 * whitespace-only string is refused for the same reason — "declared and journalled" means
 * declared, not declared as nothing.
 *
 * @throws ApiError `INVALID_ARGUMENT` naming `purpose`. The value is never echoed.
 */
export function requirePurpose(raw: unknown): string {
	if (typeof raw !== 'string') {
		throw new ApiError('INVALID_ARGUMENT', 'purpose is required, and must be a string.', {
			retryable: false,
			recovery: {
				action: 'correct_request_parameters',
				parameters: { parameter: 'purpose' },
			},
			details: { parameter: 'purpose' },
		});
	}
	const purpose = raw.trim();
	if (purpose.length === 0 || purpose.length > PURPOSE_MAX_CHARS) {
		throw new ApiError(
			'INVALID_ARGUMENT',
			`purpose must be between 1 and ${String(PURPOSE_MAX_CHARS)} characters.`,
			{
				retryable: false,
				recovery: {
					action: 'correct_request_parameters',
					parameters: { parameter: 'purpose', maximum_characters: PURPOSE_MAX_CHARS },
				},
				details: { parameter: 'purpose', maximum_characters: PURPOSE_MAX_CHARS },
			},
		);
	}
	return purpose;
}

/**
 * Refuse a budget above the published ceiling.
 *
 * `RESULT_LIMIT_EXCEEDED`, not `INVALID_ARGUMENT`, for the reason the note routes give:
 * exceeding a ceiling the contract publishes is a size problem, the ceiling is published in
 * `GET /v1/capabilities`, and the remedy is a different action from "fix your parameter".
 *
 * Checked here rather than only in a route because the same number has to be enforced for
 * MCP too, and a ceiling one adapter remembers is a ceiling the other does not have.
 */
export function requireWithinByteCeiling(requested: number): void {
	if (requested <= MAX_BYTES_PER_RESPONSE) {
		return;
	}
	throw new ApiError(
		'RESULT_LIMIT_EXCEEDED',
		`max_bytes is ${String(requested)}, which is above the published ceiling of ${String(MAX_BYTES_PER_RESPONSE)}.`,
		{
			retryable: false,
			recovery: {
				action: 'reduce_request_budget',
				parameters: { parameter: 'max_bytes', requested, ceiling: MAX_BYTES_PER_RESPONSE },
			},
			details: { parameter: 'max_bytes', requested, ceiling: MAX_BYTES_PER_RESPONSE },
		},
	);
}

/* ------------------------------------------------------------------------- *
 * Shape
 * ------------------------------------------------------------------------- */

/** How a neighbour is related to the note. See the `mutual` note in the module header. */
export type ContextRelation = 'outbound' | 'inbound' | 'mutual';

/** One heading, projected for the bundle. Twin of the note routes' heading shape. */
export interface ContextHeading {
	readonly level: number;
	readonly text: string;
	/**
	 * Character offset of the first `#` within the note as stored, frontmatter included.
	 *
	 * `offset` and not `line`: `MarkdownHeading.line` counts lines within the body *after*
	 * the properties block, so for any note with frontmatter the two disagree, and a pair of
	 * positions that look interchangeable but are not is how a section edit lands on the wrong
	 * lines. The note routes reach the same conclusion; see their heading projection.
	 */
	readonly offset: number;
}

/** One edge of the link graph, as the index holds it. */
export interface ContextOutboundEdge {
	readonly target: string;
	readonly link_count: number;
}

export interface ContextInboundEdge {
	readonly source: string;
	readonly link_count: number;
}

/**
 * The link graph around the note.
 *
 * `source` is a literal rather than a string so the provenance travels **in the contract**:
 * this is the only part of the bundle that is not derived from bytes read for this response.
 */
export interface ContextGraph {
	readonly outbound: readonly ContextOutboundEdge[];
	readonly inbound: readonly ContextInboundEdge[];
	readonly source: 'metadata_cache';
}

/** One first-hop neighbour, with the excerpt that justifies its place in the bundle. */
export interface ContextNeighbour {
	readonly path: string;
	readonly relation: ContextRelation;
	/** Total occurrences across the relation's direction(s). Strength, descending. */
	readonly link_count: number;
	/** Last modification of the neighbour's bytes, epoch milliseconds, from the file stat. */
	readonly mtime: number;
	/**
	 * `revisionOf` over the neighbour's whole content.
	 *
	 * A content hash from the same read the excerpt came from, so it is a valid write
	 * precondition for a follow-up edit and never describes a different revision than the
	 * text beside it.
	 */
	readonly revision: string;
	/** The neighbour's body, frontmatter excluded, capped at `NEIGHBOUR_EXCERPT_MAX_BYTES`. */
	readonly excerpt: string;
	/**
	 * Whether `excerpt` is the whole body or a prefix of it.
	 *
	 * Named distinctly from the response-level `meta.truncated` on purpose — see the module
	 * header. A clipped excerpt is also named in `meta.omitted` with reason `max_bytes`,
	 * because `buildContentMeta` cannot let a response report truncation without naming
	 * evidence for it.
	 */
	readonly excerpt_truncated: boolean;
}

/**
 * The bundle.
 *
 * Every member but `path` and `revision` is **absent** when it was not requested or did not
 * fit, never empty: `{}` and `[]` would mean "the note has none", while an absent key means
 * "this was not returned", and only `meta.omitted` can tell those apart. That distinction is
 * the entire point of the omission list, so it is not collapsed here.
 */
export interface ContextBundle {
	/** The validated, normalised vault-relative path the caller asked for. */
	readonly path: string;
	/** `revisionOf(content)` for the bytes read for this response. */
	readonly revision: string;
	/** The note's whole body. Present only for `include: ["content"]`. */
	readonly content?: string;
	/** Frontmatter properties, values untrusted. Narrowed at the transport boundary. */
	readonly properties?: Readonly<Record<string, unknown>>;
	readonly headings?: readonly ContextHeading[];
	readonly graph?: ContextGraph;
	readonly neighbours?: readonly ContextNeighbour[];
}

/** One assembled request, before it becomes an envelope. */
export interface ContextAssembly {
	readonly bundle: ContextBundle;
	/** What the response spent, for `successContent`'s `ContentMetaOptions.report`. */
	readonly report: BudgetReport;
	/** Every candidate that was not returned. Handed to `ContentMetaOptions.omitted`. */
	readonly omitted: readonly OmittedItem[];
	/** This endpoint's own advisory text, for `RequestContext.warnings`. */
	readonly warnings: readonly string[];
	/**
	 * The note's frontmatter warnings, as ids.
	 *
	 * Ids rather than prose because the note routes already own the prose
	 * (`advisoryWarnings` in the HTTP adapter) and two renderings of one warning is one more
	 * thing to keep in step.
	 */
	readonly frontmatterWarnings: readonly FrontMatterWarning[];
}

/** One context read, as the request states it. */
export interface ContextRequest {
	/**
	 * A vault-relative path that has already been through `normalizeVaultPath`.
	 *
	 * A precondition, not a convenience: `VaultPorts` says paths arrive already validated so
	 * the security boundary belongs to exactly one file, and a second policy here would be a
	 * second set of rules free to disagree with the first.
	 */
	readonly path: string;
	readonly purpose: string;
	/** The closed vocabulary, in any order. Duplicates are collapsed. */
	readonly include: readonly string[];
	readonly max_bytes: number;
	/**
	 * Bounds three things, all of them the neighbourhood: indexed source rows the inbound
	 * walk may visit, candidates considered per side, and neighbours returned.
	 */
	readonly max_items: number;
}

/**
 * The cooperative read budget this assembler charges each neighbour against.
 *
 * Narrow on purpose: `AdmissionHandle` in `src/core/ratelimit.ts` satisfies it structurally,
 * and nothing else about admission belongs here — the slot is held for the whole request and
 * released by whoever took it. Two triggers, one predicate, exactly as docs/concurrency.md's
 * "Accounting happens during work" specifies.
 */
export interface ReadBudget {
	/**
	 * Charge one file read and report whether the work may proceed.
	 *
	 * Charged **before** the read, because a scan spends a unit by attempting a read, not by
	 * succeeding at one. False means the deadline passed or the bucket emptied, and
	 * `stopReason()` then says which.
	 */
	charge(): boolean;
	/** Which trigger refused. `null` while work may proceed. */
	stopReason(): AbortReason | null;
}

/** What one context read records for audit. */
export interface ContextReadRecord {
	/**
	 * Who asked, as the check chain resolved them.
	 *
	 * Required, and not defaulted to an anonymous sentinel here, because a read journal that
	 * cannot name its reader is not an audit record: "why was this note read" and "who read
	 * it" are the two questions the entry exists to answer, and answering only the first is
	 * how a log becomes a log. `docs/security.md` requires actor identity on every journal
	 * entry for the same reason. Phase 1's caller is the anonymous identity, and that is a
	 * real identity rather than a placeholder — see `ANONYMOUS_CREDENTIAL_ID`.
	 */
	readonly actor: JournalActor;
	readonly path: string;
	readonly purpose: string;
	readonly include: readonly ContextInclude[];
	readonly returnedBytes: number;
	readonly returnedItems: number;
	readonly omitted: number;
}

/**
 * The journal seam this assembler needs.
 *
 * ## Why this is a port and not `ChangeJournal`
 *
 * A served read is not a `request_rejected` (nothing was refused), not a `write_planned`, and
 * above all not a `write_applied`. None of the original five operations is an honest label for
 * one, and the journal is the coordination substrate `undo` is defined against — an entry
 * there that misdescribes what happened cannot be told apart from a real one afterwards.
 *
 * So a sixth operation, `context_served`, was added to `JOURNAL_OPERATIONS` in
 * `src/core/journal.ts`. That is additive — it widens `GET /v1/audit`'s `operation` enum with a
 * value no existing filter matched — so it is not a breaking change, and the committed OpenAPI
 * document regenerates from it rather than being edited.
 *
 * **The port stays anyway**, for one reason: required rather than optional. A journal
 * dependency a caller may omit makes "purpose is recorded" true only when somebody remembered,
 * which is not a property. It also keeps this module independent of the journal's storage, so
 * the assembler can be tested without one.
 */
export interface ContextJournal {
	recordContextRead(record: ContextReadRecord, nowMs: number): void;
}

/** Everything the assembler needs besides the request. */
export interface ContextServices {
	readonly vault: VaultPorts;
	/**
	 * The per-credential file-read budget, already admitted for this request. The target
	 * note's own read is covered by admission's `expectedCost`; only the additional reads
	 * neighbour expansion performs are charged here.
	 */
	readonly reads: ReadBudget;
	readonly journal: ContextJournal;
	/** Toggle state. Injected rather than read so a bundle cannot depend on hidden state. */
	readonly gate: GateContext;
	/**
	 * Who is asking, as the check chain resolved them. Carried into the journal entry.
	 *
	 * Injected rather than read from the gate, because the gate answers "which features are
	 * on" and knows nothing about callers. It arrives from `CallerState.identity`, so both
	 * adapters attribute a read the same way — which is the property that makes the journal
	 * worth having across transports.
	 */
	readonly actor: JournalActor;
	/** Injected clock. The assembler reads no clock of its own. */
	readonly now: () => number;
}

/* ------------------------------------------------------------------------- *
 * The assembler
 * ------------------------------------------------------------------------- */

/**
 * Assemble one note's context bundle.
 *
 * The order below is the whole contract of this function, and it is deliberate:
 *
 * 1. Validate the request, the vocabulary, and the purpose — a refusal before any read.
 * 2. Gate the feature, so a disabled one never charges a read.
 * 3. Read the target note's bytes **once**; derive revision, properties, headings, links, and
 *    content from that one string.
 * 4. Walk the link index, bounded, and take the candidate list.
 * 5. Offer each requested part to the budget, in ascending cost, whole or not at all.
 * 6. Record the read.
 *
 * Parts are independent: one that does not fit does not stop the ones after it, because a
 * caller whose properties blew the ceiling still wants the headings it also asked for.
 *
 * @throws ApiError `FEATURE_DISABLED`, `OPERATION_NOT_FOUND`, `INVALID_ARGUMENT`,
 * `RESULT_LIMIT_EXCEEDED`, `INVALID_PATH` (from the caller, before this point), and whatever
 * `VaultPorts.read` raises — `NOTE_NOT_FOUND` for a path the vault does not hold.
 */
export async function assembleContext(
	request: ContextRequest,
	services: ContextServices,
): Promise<ContextAssembly> {
	// Order matters and is not arbitrary. `createBudget` runs **first** because it is the
	// boundary validation for both ceilings: negative, fractional, `NaN`, and infinite
	// amounts are refused there, and `requireWithinByteCeiling` would otherwise answer
	// `NaN <= 50000` as false and report a nonsense amount as "above the published ceiling" —
	// a size complaint about a number that is not a size.
	const budget = createBudget(request.max_bytes, request.max_items);
	requireWithinByteCeiling(request.max_bytes);
	const include = requireContextIncludes(request.include);
	const purpose = requirePurpose(request.purpose);
	// `similar` first, then the feature itself: a request naming an unserved include is
	// refused for that reason whichever toggle is also off, and the caller learns the more
	// specific of the two. Both run before the first read, so a refusal costs nothing.
	assertServed(include, services.gate);
	requireFeature('context', services.gate);

	// One read. Everything below derives from `snapshot.content`.
	const snapshot = await services.vault.files.read(request.path);
	const content = snapshot.content;
	const parsed = parseNote(content);
	const revision = revisionOf(content);

	const omissions: OmittedItem[] = [];
	const warnings: string[] = [];
	let spent = budget;

	// The graph is needed both to publish `graph` and to find neighbours, so one walk serves
	// both. It is taken only when something needs it: a caller that asked for `content` alone
	// pays for no index traversal at all.
	let graph: ContextGraph | null = null;
	let candidates: readonly Candidate[] = [];
	if (include.includes('links') || include.includes('neighbours')) {
		const tables = await services.vault.structure.linkSnapshot();
		const scan = scanGraph(request.path, tables, MAX_NEIGHBOUR_CANDIDATES);
		graph = { outbound: scan.outbound, inbound: scan.inbound, source: 'metadata_cache' };
		candidates = await takeCandidates(services.vault, scan.candidates);
		if (scan.inboundIncomplete) {
			omissions.push(omitted(request.path, 'max_items', 'inbound'));
			warnings.push(
				`The inbound side of ${request.path} is incomplete: Obsidian indexes links in one direction, ` +
					`so listing backlinks means walking every source row in the index, and the walk stopped at ` +
					`${String(MAX_NEIGHBOUR_CANDIDATES)} rows. Ask GET /v1/note/links?direction=in for the ` +
					'whole inbound list.',
			);
		}
		if (scan.candidatesOutbound > MAX_NEIGHBOUR_CANDIDATES) {
			omissions.push(omitted(request.path, 'max_items', 'outbound'));
			warnings.push(
				`This note links to more than ${String(MAX_NEIGHBOUR_CANDIDATES)} notes, so only the ` +
					`strongest ${String(MAX_NEIGHBOUR_CANDIDATES)} were considered as neighbours.`,
			);
		}
	}

	// Ascending cost: structure before body, and the body before other people's bodies.
	// Ascending cost, in the order note-read.ts uses for the same payload parts: headings
	// before properties, because a heading is a dozen bytes and a property map is the whole
	// frontmatter block, and a caller whose headings fitted should still get them when the
	// properties did not.
	const headings = include.includes('headings') ? offerPart(spent, headingsOf(parsed)) : null;
	if (headings !== null) {
		spent = headings.budget;
		if (headings.taken === false) {
			omissions.push(omitted(request.path, headings.reason, 'headings'));
		}
	}

	if (graph !== null && include.includes('links')) {
		const offered = offerPart(spent, graph);
		spent = offered.budget;
		if (offered.taken === false) {
			omissions.push(omitted(request.path, offered.reason, 'links'));
		}
	}

	const properties = include.includes('properties') ? offerPart(spent, parsed.properties) : null;
	if (properties !== null) {
		spent = properties.budget;
		if (properties.taken === false) {
			omissions.push(omitted(request.path, properties.reason, 'properties'));
		}
	}

	// Content before neighbours: a caller reasoning about this note wants its text more than
	// it wants a sample of its neighbours, and an excerpt without the note it belongs to is
	// much less useful than the note alone.
	const body = include.includes('content') ? offerPart(spent, content) : null;
	if (body !== null) {
		spent = body.budget;
		if (body.taken === false) {
			omissions.push(omitted(request.path, body.reason, 'content'));
		}
	}

	// Published whenever it was asked for, **including as an empty list**. A note with no
	// neighbours and a note whose neighbours were all refused are different answers, and the
	// difference is carried by `omitted` naming every refusal — so publishing `[]` beside a
	// non-empty omission list says "none returned, here they all are", which is exactly
	// right. Making the key absent instead would leave a caller unable to tell "not asked
	// for" from "asked for and got nothing".
	let neighbours: readonly ContextNeighbour[] = [];
	if (include.includes('neighbours')) {
		const assembled = await assembleNeighbours(candidates, spent, services);
		spent = assembled.budget;
		neighbours = assembled.neighbours;
		omissions.push(...assembled.omitted);
		warnings.push(...assembled.warnings);
	}

	const bundle: ContextBundle = Object.freeze({
		path: request.path,
		revision,
		...(body?.taken === true ? { content } : {}),
		...(headings?.taken === true ? { headings: headingsOf(parsed) } : {}),
		...(properties?.taken === true ? { properties: parsed.properties } : {}),
		...(graph !== null && include.includes('links') ? { graph } : {}),
		...(include.includes('neighbours') ? { neighbours } : {}),
	});

	// Once, after the bundle exists, so the record describes what actually happened rather
	// than what was intended. A throw here is not caught: the journal is an in-memory append
	// that cannot fail in practice, and swallowing one would lose the audit record of why a
	// note was read while returning a bundle that looks complete.
	services.journal.recordContextRead(
		{
			actor: services.actor,
			path: request.path,
			purpose,
			include,
			returnedBytes: spent.spentBytes,
			returnedItems: spent.spentItems,
			omitted: omissions.length,
		},
		services.now(),
	);

	return Object.freeze({
		bundle,
		report: budgetReport(spent),
		omitted: Object.freeze(omissions),
		warnings: Object.freeze(warnings),
		frontmatterWarnings: parsed.warnings,
	});
}

/* ------------------------------------------------------------------------- *
 * Gating
 * ------------------------------------------------------------------------- */

/**
 * Refuse `include: ["similar"]`, with the answer that fits the condition.
 *
 * Two conditions, two codes, because they have different remedies. `search` switched off is
 * `FEATURE_DISABLED` naming the toggle the user turns. `search` switched on in a build with
 * no semantic expansion is `OPERATION_NOT_FOUND`: the operation this request names is one
 * this build does not serve, and the recovery is to read `GET /v1/capabilities` rather than to
 * change a setting that is already right.
 *
 * Never a partial bundle. "The neighbours are here and the semantic ones are not" is the
 * silent-partial-result failure this repository is organised against, and `OMISSION_REASONS`
 * has no member that could honestly describe it.
 */
function assertServed(include: readonly ContextInclude[], gate: GateContext): void {
	if (!include.includes('similar')) {
		return;
	}
	assertFeatureEnabled('search', gate);
	throw new ApiError(
		'OPERATION_NOT_FOUND',
		'This build assembles context without semantic expansion, so include: ["similar"] is not served.',
		{
			retryable: false,
			recovery: {
				action: 'read_capabilities',
				tool: 'capabilities',
				parameters: { feature: 'search', include: ['similar'] },
			},
			details: { include: ['similar'], served: [...SERVED_CONTEXT_INCLUDES] },
		},
	);
}

/* ------------------------------------------------------------------------- *
 * The link graph
 * ------------------------------------------------------------------------- */

/** One neighbour candidate: a path, how it is related, and how strongly. */
interface Candidate {
	readonly path: string;
	readonly relation: ContextRelation;
	readonly link_count: number;
	/** From the file stat. `null` when the index names a file the vault no longer has. */
	readonly mtime: number | null;
}

/** What the index holds, after the bounded inbound walk. */
interface GraphScan {
	readonly outbound: readonly ContextOutboundEdge[];
	readonly inbound: readonly ContextInboundEdge[];
	readonly candidates: readonly Candidate[];
	readonly candidatesOutbound: number;
	readonly candidatesInbound: number;
	readonly inboundIncomplete: boolean;
}

/**
 * Read both directions of the link graph around one note.
 *
 * Outbound is one row lookup — the index is keyed by *source*, so `resolved[path]` is the
 * whole answer. Inbound has no index at all: Obsidian exposes no backlink helper, so
 * counting or listing inbound links means visiting every source row, which is why this walk
 * carries the only ceiling in the method and why its incompleteness is declared.
 *
 * ## The row ceiling is `max_items`, and it is not charged to the response budget
 *
 * The rows visited are *considered*, not returned, so charging them one item each — which is
 * what `linkCountsFor` does on the note routes, where `max_items` bounds nothing else — would
 * spend this endpoint's item ceiling on an answer the caller never receives and leave nothing
 * for the neighbours. So `max_items` caps the walk at `max_items` rows and the response
 * budget is left to describe what was returned. The declared reason is still literally true:
 * `max_items` is the number that stopped it.
 *
 * Rows are visited in sorted order (`linkedSources` sorts), so the edges found before the
 * ceiling are the same on every run rather than whatever the key iteration reached first.
 */
function scanGraph(path: string, tables: LinkSnapshot, rowLimit: number): GraphScan {
	const outboundRow = linksFrom(tables.resolved, path);
	const outbound: ContextOutboundEdge[] = [];
	const outboundStrength = new Map<string, number>();

	for (const target of Object.keys(outboundRow ?? {}).sort()) {
		const count = outboundRow?.[target];
		if (target === path || count === undefined || count <= 0) {
			continue;
		}
		outbound.push({ target, link_count: count });
		outboundStrength.set(target, count);
	}

	const inbound: ContextInboundEdge[] = [];
	const inboundStrength = new Map<string, number>();
	let walked = 0;
	let inboundIncomplete = false;

	for (const source of linkedSources(tables.resolved)) {
		if (source === path) {
			continue;
		}
		if (walked >= rowLimit) {
			inboundIncomplete = true;
			break;
		}
		walked += 1;
		const count = tables.resolved[source]?.[path];
		if (count === undefined || count <= 0) {
			continue;
		}
		inbound.push({ source, link_count: count });
		inboundStrength.set(source, count);
	}

	const candidates: Candidate[] = [];
	for (const [target, count] of outboundStrength) {
		candidates.push({ path: target, relation: 'outbound', link_count: count, mtime: null });
	}
	for (const [source, count] of inboundStrength) {
		const existing = candidates.find((candidate) => candidate.path === source);
		if (existing === undefined) {
			candidates.push({ path: source, relation: 'inbound', link_count: count, mtime: null });
			continue;
		}
		// Both directions: reported as `mutual` rather than as whichever side happened to be
		// seen first, because a half-truth an agent acts on is worse than a wider enum.
		candidates[candidates.indexOf(existing)] = {
			...existing,
			relation: 'mutual',
			link_count: existing.link_count + count,
		};
	}

	return {
		outbound,
		inbound,
		candidates,
		candidatesOutbound: outboundStrength.size,
		candidatesInbound: inboundStrength.size,
		inboundIncomplete,
	};
}

/**
 * The candidates worth reading, in the only order they will ever be returned in.
 *
 * ## Two passes, one answer
 *
 * The order is strength, then recency, then path. Recency needs an `mtime`, and `mtime` needs
 * a metadata lookup per candidate — so the cap is applied on **strength alone** first, and
 * only the survivors are stat'ed. That is not an approximation: strength dominates the
 * comparator, so a candidate outside the strongest `MAX_NEIGHBOUR_CANDIDATES` could never have
 * outranked one inside it. A 5,000-link note therefore costs 5,000 cheap sorts and at most
 * 200 stats.
 *
 * The final tie-break on path is not decoration. Two notes routinely share an `mtime`, and an
 * order that depends on which one the index happened to list first would make the same
 * request return different neighbours on different runs — an agent could not tell a changed
 * vault from a reshuffled answer.
 */
async function takeCandidates(
	vault: VaultPorts,
	candidates: readonly Candidate[],
): Promise<readonly Candidate[]> {
	const strongest = candidates
		.slice()
		.sort((left, right) => right.link_count - left.link_count || left.path.localeCompare(right.path))
		.slice(0, MAX_NEIGHBOUR_CANDIDATES);

	const described: Candidate[] = [];
	for (const candidate of strongest) {
		// A metadata lookup, not a read: `mtime` is the only thing wanted here, and it is
		// free. A path the index names and the vault does not hold keeps `mtime: null` and is
		// named `not_cached` when its turn comes.
		const file = await vault.files.getFile(candidate.path);
		described.push({ ...candidate, mtime: file === null ? null : file.mtime });
	}

	return described.sort(compareCandidates);
}

/**
 * The neighbour order: strength, then recency, then path.
 *
 * Exported because it is the contract half of "ordered by relationship strength, then
 * recency of modification" — a test can hold it to that sentence, and a caller can predict
 * which neighbour a larger budget would add.
 */
export function compareCandidates(left: Candidate, right: Candidate): number {
	if (left.link_count !== right.link_count) {
		return right.link_count - left.link_count;
	}
	const leftMtime = left.mtime ?? 0;
	const rightMtime = right.mtime ?? 0;
	if (leftMtime !== rightMtime) {
		return rightMtime - leftMtime;
	}
	return left.path.localeCompare(right.path);
}

/* ------------------------------------------------------------------------- *
 * Neighbours
 * ------------------------------------------------------------------------- */

/**
 * How many candidates neighbour selection will consider at all.
 *
 * **A server-side bound, not a published limit and not caller-controllable.** It exists for
 * two reasons that pull the same way:
 *
 * 1. **Cost.** Ordering needs an `mtime` per candidate, and the order has to be total before
 *    the first byte is spent, so every candidate is stat'ed. On a note with 5,000 backlinks
 *    that is 5,000 lookups to decide which twenty to read.
 * 2. **The omission list.** `omitted` is a *response*, so an unbounded candidate set produces
 *    a list larger than the budget it is reporting — the same defect one level up.
 *
 * 200 rather than the caller's `max_items`, deliberately. `max_items` bounds what is
 * **returned**; this bounds what is **considered**, and the two must not be the same number:
 * if they were, a caller asking for `max_items: 1` on a note with three links would get one
 * neighbour and one aggregate omission naming the *note*, when docs/context-retrieval.md is
 * explicit that each refused neighbour is named with its reason. With the cap above the
 * caller's, every refused neighbour inside it is named individually, which is the contract,
 * and the aggregate declaration is reserved for the rare case where the candidate set itself
 * was larger than the server will consider.
 *
 * Sized well above any realistic `max_items` (which has no published ceiling) so the common
 * case never reaches it.
 */
export const MAX_NEIGHBOUR_CANDIDATES = 200;

/**
 * The largest excerpt one neighbour may contribute, whatever the budget allows.
 *
 * Not a published limit and not caller-controlled in v1: the caller's control is
 * `max_bytes`. The cap exists because a bundle of twenty *whole* notes is a vault ingest
 * wearing a different hat, and a note's first screen is what tells an agent whether the rest
 * is worth a second request. 2,000 bytes is roughly a paragraph and a half — enough to
 * recognise a note, small enough that twenty of them stay inside the published 50,000-byte
 * ceiling.
 *
 * An excerpt cut here reports `excerpt_truncated: true` **and** is named in `meta.omitted`
 * with reason `max_bytes`. That is not belt and braces: `buildContentMeta` derives
 * `truncated` from the omission list, so a clipped item with no omission would report a
 * complete response while having cut text out of one of its items.
 */
export const NEIGHBOUR_EXCERPT_MAX_BYTES = 2_000;

interface NeighbourAssembly {
	readonly neighbours: readonly ContextNeighbour[];
	readonly budget: Budget;
	readonly omitted: readonly OmittedItem[];
	readonly warnings: readonly string[];
}

/**
 * Read the candidates in order, under both budgets.
 *
 * ## Why the read budget is checked before the read
 *
 * The cost of a neighbour is its excerpt, which is unknown until the file has been read — so
 * a naive loop reads every candidate and then discovers the budget was spent. That is up to
 * `max_items` file reads on the user's event loop for an answer the caller will never see.
 * Here the ceilings are checked first: a candidate that cannot be afforded at all is named
 * without being read, and only the survivors are charged and read.
 *
 * ## Why an unreadable neighbour is `not_cached`
 *
 * The index names a path and the vault does not have readable bytes for it: the file was
 * deleted, renamed, or is failing I/O. `not_cached` is the closed set's member for "this
 * candidate exists and its content was not available to us" (docs/context-retrieval.md names
 * it for exactly this case), and it is a poor fit for "the file is gone" — but inventing a
 * ninth reason is forbidden, and a wrong-but-declared reason is recoverable where a silent
 * drop is not.
 */
async function assembleNeighbours(
	candidates: readonly Candidate[],
	budget: Budget,
	services: ContextServices,
): Promise<NeighbourAssembly> {
	const neighbours: ContextNeighbour[] = [];
	const omissions: OmittedItem[] = [];
	const warnings: string[] = [];
	let spent = budget;
	let unreadable = 0;
	let clipped = 0;

	for (const candidate of candidates) {
		const relation = candidate.relation;
		const blocked = blockingReasons(spent, 0, 1);
		if (blocked.length > 0) {
			omissions.push(omitted(candidate.path, blocked[0] ?? 'max_bytes', relation));
			continue;
		}
		if (!services.reads.charge()) {
			omissions.push(omitted(candidate.path, services.reads.stopReason() ?? 'rate_limit', relation));
			continue;
		}

		let snapshot: FileSnapshot;
		try {
			snapshot = await services.vault.files.read(candidate.path);
		} catch {
			// The port raises `NOTE_NOT_FOUND` for a vanished path and `INTERNAL_ERROR` for a
			// failed read. Both are "this candidate produced no excerpt", and both are
			// declared rather than swallowed — the alternative is a bundle that looks
			// complete because a broken file happened to be in the middle of the list.
			unreadable += 1;
			omissions.push(omitted(candidate.path, 'not_cached', relation));
			continue;
		}

		// Trimmed of the newline a properties block leaves behind, so the excerpt is the note
		// as a reader sees it rather than as the parser hands it back.
		const excerpt = excerptOf(snapshot.content, Math.min(NEIGHBOUR_EXCERPT_MAX_BYTES, allowance(spent)));
		const neighbour: ContextNeighbour = {
			path: candidate.path,
			relation,
			link_count: candidate.link_count,
			// The stat that travelled with these bytes, not the pre-read lookup used to order
			// the candidates: it describes the content the excerpt and the revision came from,
			// which is what the snapshot guarantee is about.
			mtime: snapshot.mtime,
			revision: revisionOf(snapshot.content),
			excerpt: excerpt.text,
			excerpt_truncated: excerpt.clipped,
		};

		const cost = byteCostOf(neighbour);
		const refused = blockingReasons(spent, cost, 1);
		if (refused.length > 0) {
			omissions.push(omitted(candidate.path, refused[0] ?? 'max_bytes', relation));
			continue;
		}
		spent = spend(spent, cost, 1);
		neighbours.push(neighbour);

		if (neighbour.excerpt_truncated) {
			clipped += 1;
			omissions.push(omitted(candidate.path, 'max_bytes', relation));
		}
	}

	if (unreadable > 0) {
		warnings.push(
			`${String(unreadable)} neighbour(s) could not be read and are listed in meta.omitted with ` +
				'reason "not_cached". The link index names a path the vault has no readable bytes for; ' +
				'reading them individually would report NOTE_NOT_FOUND.',
		);
	}
	if (clipped > 0) {
		warnings.push(
			`${String(clipped)} neighbour excerpt(s) were cut to ${String(NEIGHBOUR_EXCERPT_MAX_BYTES)} ` +
				'bytes and report excerpt_truncated. Read the note directly for its whole body.',
		);
	}

	return {
		neighbours: Object.freeze(neighbours),
		budget: spent,
		omitted: Object.freeze(omissions),
		warnings: Object.freeze(warnings),
	};
}

/** Bytes still available for one more excerpt, never negative. */
function allowance(budget: Budget): number {
	return Math.max(0, budget.maxBytes - budget.spentBytes);
}

/**
 * The first `maxBytes` of a note's body.
 *
 * The **body**, not the file: a properties block is not context, it is the thing
 * `include: ["properties"]` is for, and every byte of it would be spent twice. When the note
 * has no properties block the body is the whole note, so nothing is lost.
 *
 * Cut on a code-point boundary, never mid-character. A 2,000-byte cut through a multi-byte
 * character produces a replacement character in the middle of an agent's context, which is
 * both wrong and invisible.
 */
export function excerptOf(content: string, maxBytes: number): { readonly text: string; readonly clipped: boolean } {
	// Trimmed at the front: `FrontMatterSplit.body` resumes immediately after the closing
	// fence, so a note with properties opens with the newline that followed it. That byte is
	// not context, and every byte here is spent from an agent's window.
	const body = parseNote(content).frontMatter.body.replace(/^\s+/, '');
	const encoder = new TextEncoder();
	if (encoder.encode(body).byteLength <= maxBytes) {
		return { text: body, clipped: false };
	}

	let used = 0;
	let end = 0;
	// `for…of` iterates code points, so a surrogate pair is measured — and kept — as one
	// character.
	for (const character of body) {
		const width = encoder.encode(character).byteLength;
		if (used + width > maxBytes) {
			break;
		}
		used += width;
		end += character.length;
	}
	return { text: body.slice(0, end), clipped: true };
}

/* ------------------------------------------------------------------------- *
 * Budget primitives
 * ------------------------------------------------------------------------- */

/** UTF-8 bytes of one payload part. `String.length` would undercount every non-ASCII note. */
const utf8 = new TextEncoder();

/** What one payload part costs against the byte budget. */
function byteCostOf(value: unknown): number {
	return utf8.encode(JSON.stringify(value) ?? 'null').byteLength;
}

/**
 * One part's offer, as a discriminated union.
 *
 * A union rather than three independent fields because the refusal has to *carry* its
 * reason: a shape where `reason` could be `null` on the not-taken arm is a shape where a
 * caller can reach `omitted(path, part.reason, …)` with nothing to name, which is the one
 * thing `OmittedItem` exists to prevent.
 */
type PartOffer =
	| { readonly budget: Budget; readonly taken: true; readonly reason: null }
	| { readonly budget: Budget; readonly taken: false; readonly reason: BudgetOmissionReason };

/**
 * Offer one part to the budget, whole or not at all.
 *
 * `items` is 0 for every part of the note itself: a field of a note is not one of the "items"
 * a `max_items` ceiling is about, and charging it as one would make `budget.returned_items`
 * count properties rather than neighbours. Only a neighbour costs an item.
 *
 * A part that does not fit is refused whole, which is what keeps `returned_bytes` describing
 * a response that was actually sent. The value is passed alongside the decision so the caller
 * cannot offer one thing and return another.
 */
function offerPart(budget: Budget, value: unknown): PartOffer {
	const cost = byteCostOf(value);
	const blocked = blockingReasons(budget, cost, 0);
	if (blocked.length > 0) {
		return { budget, taken: false, reason: blocked[0] ?? 'max_bytes' };
	}
	return { budget: spend(budget, cost, 0), taken: true, reason: null };
}

/** Headings, projected for the bundle and derived from the bytes read for this response. */
function headingsOf(parsed: ParsedNote): readonly ContextHeading[] {
	return Object.freeze(
		parsed.headings.map((heading) =>
			Object.freeze({ level: heading.level, text: heading.text, offset: heading.offset }),
		),
	);
}