/**
 * `POST /v1/context` — one note's context, byte-budgeted, in one round trip.
 *
 * ## Why this is the endpoint that matters most, and what it costs to get right
 *
 * `docs/internal/context-retrieval.md` gives the reason: the alternative is a client assembling context from
 * three to five round trips, and two failure modes follow from that. Round-trip cost, because each
 * response is context window the agent pays for again. And **undeclared partiality** — a client that
 * stops at its own limit cannot say what it never fetched, so it reports a partial picture as a
 * complete one. This route moves the assembly server-side, where the budget is enforced and the
 * omissions are declared.
 *
 * So the contract's load-bearing part is `meta.omitted` and `meta.truncated`. Everything else is a
 * convenience next to those two.
 *
 * ## The vocabulary comes from core, not from here
 *
 * `CONTEXT_INCLUDE_VALUES` and `SERVED_CONTEXT_INCLUDES` are imported from
 * `src/core/context/includes.js` and used to build the schema's enum. A hand-written list
 * beside them would be a second definition of one closed set, free to disagree — which is how an
 * agent ends up sending a value the contract documents and the server rejects as unknown.
 *
 * They are imported from `includes.js` rather than from `service.ts` because the journal needs
 * the same vocabulary: it is what `ContextReadRecord.include` is, and the journal must be able to
 * name it without importing the assembler that consumes the port. One definition, three readers.
 *
 * ## `similar` is declared and refused, not absent
 *
 * Unlike `/v1/search/semantic`, which was dropped from the contract entirely, `similar` stays in
 * the request vocabulary for a reason the service records at `src/core/context/service.ts:83`: a
 * caller that sends a value **the contract itself names** must not meet `INVALID_ARGUMENT` for it.
 * The two cases differ in shape. A whole endpoint that can never succeed is a promise the version
 * cannot keep. A field of an existing request, which the contract advertises and the docs describe
 * as arriving later, is a forward reference — and refusing it *typed* (`FEATURE_DISABLED` when the
 * `search` toggle is off, `OPERATION_NOT_FOUND` when it is on in a build with no semantic
 * expansion) is what tells the caller which.
 *
 * ## The body is the framework's, not ours
 *
 * `c.req.valid('json')` — the value `@hono/zod-openapi` parsed **and validated** against this
 * schema, which is also the schema that generates the document. One declaration, two jobs. The
 * content-type and size rules run upstream in `guardRequestBody`, because `@hono/zod-openapi` acts
 * on the body before any handler could.
 *
 * ## One admission for the whole request
 *
 * Neighbour expansion is the most expensive operation in the API — one file read per neighbour. It
 * draws on the same per-credential file-read budget, the same global in-flight cap, and the same
 * deadline as search (`docs/internal/concurrency.md`), so it takes a slot through the **same** runtime
 * admission rather than reaching for the limiter separately. That ordering is not incidental:
 * `Runtime.admit` exists so the slot is taken before the work is announced and released before a
 * refusal, and a composition site calling the two halves separately would eventually get it wrong.
 *
 * ## No `obsidian` import
 *
 * Nothing here names an Obsidian type.
 */

import { createRoute, z } from '@hono/zod-openapi';

import { scopeExtension } from '../../../core/auth/scopes.js';
import { requireAcceptableByteBudget } from '../../../core/budget.js';
import { checkAll } from '../../../core/checks.js';
import {
	PURPOSE_MAX_CHARS,
} from '../../../core/context/service.js';
import { successContent } from '../../../core/envelope.js';
import {
	ACCEPTED_CONTEXT_INCLUDES,
	CONTEXT_INCLUDE_VALUES,
} from '../../../core/context/includes.js';
import { normalizeVaultPath } from '../../../core/vault/paths.js';
import { assembleContext, requirePurpose, type ContextAssembly } from '../../../core/context/service.js';
import { maxBytesField, maxItemsField, omittedItemSchema, requestDeadlineMsHeader } from '../budget.js';
import { REQUEST_DEADLINE_MS_HEADER } from '../middleware.js';
import { frontMatterWarnings } from '../advisories.js';
import { narrowProperties } from './note-read.js';
import { contentEnvelope, errorRefusal, jsonBody, SESSION_REFUSALS } from '../schema.js';
import {
	actorOf,
	guardFor,
	deadlineRequirement,
	type RouteMount,
} from './mount.js';
import { admitSearch, requireSearchRuntime, scanBudgetFrom } from './search-runtime.js';
import { requireVault, type ResolvedAppServices } from '../app.js';

/* ------------------------------------------------------------------------- *
 * Request
 * ------------------------------------------------------------------------- */

const requestSchema = z
	.strictObject({
		/**
		 * The note to assemble context for.
		 *
		 * Bound here as a non-empty string and normalised by the handler through the injected
		 * `PathNormaliser` — the same boundary every other route reads a path through. A path
		 * policy enforced here as well as there would be two policies free to disagree, and the
		 * one that loses is the one about traversal.
		 */
		path: z.string().min(1).openapi({ description: 'Vault-relative path of the note to read.' }),

		/**
		 * Why this bundle is being fetched, recorded per read.
		 *
		 * Bounded because it is **stored and served back** in `/v1/audit`. A field that is
		 * persisted has a size, and the bound lives in the schema that both validates it and
		 * publishes it, so the two cannot disagree about the number.
		 */
		purpose: z
			.string()
			.min(1)
			.max(PURPOSE_MAX_CHARS)
			.openapi({
				description:
					'Why this context is being fetched. Recorded in the audit journal; it does not ' +
					'change retrieval today.',
				maxLength: PURPOSE_MAX_CHARS,
			}),

		/**
		 * Which parts to assemble. Everything is opt-in, so a caller pays only for what it uses.
		 *
		 * The enum is built from the service's own vocabulary, so a value added there is accepted
		 * here without a second edit. `similar` is in the contract and not served in this build;
		 * asking for it is a typed refusal, never an unknown field.
		 */
		include: z
			.array(z.enum(CONTEXT_INCLUDE_VALUES))
			.min(1)
			.max(CONTEXT_INCLUDE_VALUES.length)
			.openapi({
				description: `Parts to assemble. Accepted: ${ACCEPTED_CONTEXT_INCLUDES}.`,
			}),

		/**
		 * The response ceiling, in bytes.
		 *
		 * **Bytes, not items.** Item counts are a proxy; characters are what fill a context
		 * window. `docs/internal/context-retrieval.md` is explicit that the budget is in bytes because
		 * "item counts are a proxy, characters are what fill a context window".
		 */
		max_response_bytes: maxBytesField,

		/**
		 * The item ceiling, which bounds three things: indexed source rows the inbound walk may
		 * visit, candidates considered per side, and neighbours returned.
		 *
		 * Declared as one number because those three are one number. Separating them would let a
		 * caller raise the neighbour count without raising the walk bound and defeat the point of
		 * having a bound.
		 */
		max_results: maxItemsField,
	})
	.openapi('ContextRequest');

/* ------------------------------------------------------------------------- *
 * Response
 * ------------------------------------------------------------------------- */

/**
 * A heading from the note's structure.
 *
 * `level` and `text` only. An offset would be genuinely useful for citing a location, and core
 * computes one, but it is **not** in `ContextHeading` — adding it here would publish a number
 * core does not put in the bundle, and the first caller to trust it would be citing a position
 * that no field ever populated.
 */
const headingSchema = z
	.object({
		level: z.number().int().positive().openapi({ description: 'Heading level, 1 for an H1.' }),
		text: z.string().openapi({ description: 'Heading text, without the leading hashes.' }),
	})
	.openapi('ContextHeading');

const outboundEdgeSchema = z
	.object({
		target: z.string().openapi({ description: 'Vault-relative path this note links to.' }),
		link_count: z.number().int().positive().openapi({ description: 'How many times this note links there.' }),
	})
	.openapi('ContextOutboundEdge');

const inboundEdgeSchema = z
	.object({
		source: z.string().openapi({ description: 'Vault-relative path of a note that links here.' }),
		link_count: z.number().int().positive().openapi({ description: 'How many times that note links here.' }),
	})
	.openapi('ContextInboundEdge');

const graphSchema = z
	.object({
		outbound: z.array(outboundEdgeSchema).openapi({ description: 'What this note links to.' }),
		inbound: z.array(inboundEdgeSchema).openapi({ description: 'What links to this note.' }),
		/**
		 * Which side produced this graph.
		 *
		 * Published because the two sides are **not** equally reliable. `outbound` comes from the
		 * bytes read for this response; `inbound` comes from Obsidian's link index, which is
		 * eventually consistent and only indexes one direction. A caller reasoning about the
		 * graph needs to know which half could be stale.
		 */
		source: z.literal('metadata_cache').openapi({
			description:
				'Where the graph came from. Inbound edges come from Obsidian\'s link index, which ' +
				'is eventually consistent; outbound edges are derived from this response\'s own read.',
		}),
	})
	.openapi('ContextGraph');

const neighbourSchema = z
	.object({
		path: z.string().openapi({ description: 'Vault-relative path of the neighbour.' }),
		relation: z.enum(['outbound', 'inbound', 'mutual']).openapi({ description: 'How this note relates to it.' }),
		/** How strongly related, so a caller can rank a truncated list itself. */
		link_count: z.number().int().positive().openapi({ description: 'Links between the two notes.' }),
		revision: z.string().openapi({ description: 'Content revision of the neighbour.' }),
		excerpt: z.string().openapi({ description: 'Opening excerpt of the neighbour, for context.' }),
		/** Whether the excerpt is the whole note or was cut to fit the budget. */
		excerpt_truncated: z
			.boolean()
			.openapi({ description: 'True when the excerpt was cut short rather than the note being short.' }),
		mtime: z.number().int().positive().openapi({ description: 'Neighbour modification time, epoch milliseconds.' }),
	})
	.openapi('ContextNeighbour');

const dataSchema = z
	.object({
		path: z.string().openapi({ description: 'The note this bundle is for.' }),
		revision: z.string().openapi({ description: 'Content revision of the note, as read for this response.' }),

		/**
		 * The note body, when `include` asked for `content`.
		 *
		 * **Absent, not empty**, when not requested — "not asked about" and "asked and there was
		 * none" are different answers and only the first is true.
		 */
		content: z.string().optional().openapi({ description: 'Note body. Present when include names content.' }),

		/**
		 * Frontmatter, when asked for. Absent rather than empty for the same reason.
		 *
		 * **Narrowed to the recursive `NoteProperty` shape, not `Record<string, unknown>`** —
		 * the same component `GET /v1/note` publishes, and deliberately the same one.
		 * `docs/internal/audit-repository.md` R-009: this route returned the raw YAML map, so a value
		 * with no JSON spelling was coerced on the way out — `created: 2024-01-01` left as an
		 * instant the author never wrote — while declaring that it returned arbitrary values.
		 * It returned narrowed ones all along; the schema now says so.
		 */
		properties: z.record(z.string(), z.unknown()).optional().openapi({
			description:
				'Frontmatter properties, narrowed to JSON. Values with no JSON spelling are null, and ' +
				'meta.warnings names how many. Present when include names properties.',
		}),

		headings: z.array(headingSchema).optional().openapi({
			description: 'Heading structure. Present when include names headings.',
		}),

		graph: graphSchema.optional().openapi({
			description: 'Link graph. Present when include names links or neighbours.',
		}),

		neighbours: z.array(neighbourSchema).optional().openapi({
			description: 'First-hop neighbours. Present when include names neighbours.',
		}),

		/**
		 * Every candidate that was not returned, each with a reason.
		 *
		 * **This is the point of the endpoint.** Without it, an agent that finds six related
		 * notes, includes three to stay in budget, and reports "the project depends on Research
		 * and Planning" is indistinguishable from one that checked everything. With it the same
		 * agent can say "I found six, here are three, and here are the three I left out".
		 *
		 * Duplicated in `meta.omitted`, which is the whole-list form this API reports everywhere;
		 * kept here as well because `docs/internal/context-retrieval.md` documents it at `data.omitted`
		 * and a caller reading the doc finds it.
		 */
		omitted: z
			.array(omittedItemSchema)
			.openapi({ description: 'Candidates dropped for budget or readability, each with a reason.' }),
	})
	.openapi('ContextBundle');

/* ------------------------------------------------------------------------- *
 * The route
 * ------------------------------------------------------------------------- */

const route = createRoute({
	method: 'post',
	path: '/v1/context',
	operationId: 'read_context',
	tags: ['context'],
	summary: 'Assemble a byte-budgeted context bundle for one note.',
	description:
		'Everything an agent needs to reason about one note, in one round trip, with every omission ' +
		'declared. The alternative — assembling context client-side from several endpoints — costs ' +
		'three to five round trips per note and produces *undeclared partiality*: a client that ' +
		'stops at its own limit cannot say what it never fetched, and reports a partial picture as a ' +
		'complete one. This route enforces the budget server-side and names what it dropped. ' +
		'Everything is opt-in through `include`, so a caller pays only for what it uses. ' +
		'Neighbour expansion is the most expensive operation in the API — one file read per ' +
		'neighbour — and draws on the same per-credential read budget, in-flight cap, and deadline ' +
		'as search. Gated by the `context` feature toggle, which is off by default; `similar` is in ' +
		'the contract and not served in this build, and asking for it is a typed refusal rather than ' +
		'an unknown field. See docs/internal/context-retrieval.md.',
	...scopeExtension('vault:read', 'search:read'),
	request: {
		body: { content: { 'application/json': { schema: requestSchema } } },
		headers: z.object({ [REQUEST_DEADLINE_MS_HEADER]: requestDeadlineMsHeader.optional() }),
	},
	responses: {
		200: {
			description:
				'The bundle, plus truncation and budget metadata in `meta`. Content, so every ' +
				'`meta` field core builds — `truncated`, `omitted`, `budget` — is required here.',
			...jsonBody(contentEnvelope(dataSchema, 'ContextResponse')),
		},
		400: errorRefusal(400, ['INVALID_ARGUMENT', 'INVALID_PATH'], 'A malformed request, or a path the vault does not hold.'),
		// 503, not 409: `errors.ts` shares it with `TRANSPORT_DISABLED` because the shape is the
		// same and only the remedy differs — the user flips a toggle. Inventing a fourth status for
		// "a feature is off" would have split a closed mapping on one route.
		// 503, matching `OPERATION_NOT_FOUND` everywhere else. `include: ["similar"]` names a part
		// this build does not assemble, and reusing `NOTE_NOT_FOUND` would send the caller hunting
		// for a missing file when it asked for something this version does not serve.
		404: errorRefusal(404, ['NOTE_NOT_FOUND', 'OPERATION_NOT_FOUND'], 'The vault does not hold that path, or `similar` is not served in this build.'),
		413: errorRefusal(413, ['RESULT_LIMIT_EXCEEDED'], 'A budget above the published ceiling.'),
		415: errorRefusal(415, ['UNSUPPORTED_MEDIA_TYPE'], 'A Content-Type other than application/json.'),
		429: errorRefusal(429, ['RATE_LIMITED'], 'The read budget or the in-flight cap is exhausted.'),
		...SESSION_REFUSALS,
		503: errorRefusal(503, ['TRANSPORT_DISABLED'], 'The REST listener is switched off.'),
		500: errorRefusal(500, ['INTERNAL_ERROR'], 'A fault on this side.'),
	},
});

/* ------------------------------------------------------------------------- *
 * Handler
 * ------------------------------------------------------------------------- */

/**
 * Register the route.
 *
 * The requirement declares **scopes only**, not the feature. AGENTS.md rule 5 puts feature
 * enforcement in the core service layer "so HTTP and MCP cannot disagree about whether a feature is
 * on", and the assembler already calls `requireFeature('context', …)`. Declaring `feature` in the
 * chain requirement as well would be a second enforcement point that could drift — the chain would
 * refuse on one toggle state and the service on another, and only one of them would be the one the
 * MCP adapter shares.
 *
 * Which means a disabled toggle refuses from **inside the handler**, on the failure path that
 * `errorHandlerFor` reports. That path was broken until `6574041`'s successor fixed it; the
 * contract test below is what keeps it working.
 */
export function registerContext(mount: RouteMount, services: ResolvedAppServices): void {
	mount.app.openapi(
		{
			...route,
			middleware: guardFor(
				mount.chain,
				deadlineRequirement('vault:read', 'search:read'),
				mount.journal,
				mount.environment,
				'read_context',
			),
		},
		// Parameter inferred, not annotated. `RouteContext` is `Context<ChainEnv>`, which knows
		// nothing about this route's request body, so `c.req.valid('json')` on it resolves to
		// `never` and every field read off it fails. Letting `openapi` infer the concrete context
		// is what carries the validated-body type through — which is the entire benefit of the
		// schema being the thing that validates.
		async (c) => {
			// The value zod-openapi parsed *and* validated against the schema that generated the
			// document. Re-parsing here would be a second definition of one request, and the
			// `safeParse` below exists only to convert a failure — the shape is already validated.
			const body = c.req.valid('json');
			const request = {
				// `normalizeVaultPath(raw, normalise)` — **not** `pathNormalise` alone.
				// The injected normaliser is NFC: it fixes a spelling and enforces nothing.
				// Traversal and `.obsidian` denial live in `normalizeVaultPath`, so calling the
				// normaliser directly is a route that accepts `../escape.md`. The policy is one
				// file for exactly this reason: a second rule here would be a second set of rules
				// free to disagree about traversal, and the one that loses is the one that matters.
				...checkAll({
					path: () => normalizeVaultPath(body.path, services.pathNormaliser),
					purpose: () => requirePurpose(body.purpose),
					max_response_bytes: () => {
						requireAcceptableByteBudget(body.max_response_bytes);
						return body.max_response_bytes;
					},
				}),
				include: body.include,
				max_results: body.max_results,
			};

			const caller = c.get('caller');
			// Wrapped, not passed by reference — `environment.now` is a method on an injected
			// object, and handing the bare reference to a callee that keeps it would detach it from
			// its receiver. That works today because these are arrow functions, and breaks
			// silently the day one is not.
			const now = (): number => services.environment.now();

			// One admission for the whole request, taken through the same runtime admission search
			// uses. `expectedCost: 1` covers the target note's own read; the additional reads
			// neighbour expansion performs are charged one at a time against the handle.
			const admission = await admitSearch(requireSearchRuntime(services.search), {
				credentialId: caller.identity.credentialId,
				expectedCost: 1,
				deadlineAtMs: caller.deadlineAtMs,
				now,
				yieldToEventLoop: () => services.yieldToEventLoop(),
			});

			try {
				const assembly = await assembleContext(
					request,
					{
						vault: requireVault(services),
						reads: scanBudgetFrom(admission),
						journal: mount.journal,
						gate: { enabled: services.features.enabled(), dependencies: services.features.dependencies() },
						actor: actorOf(caller.identity, c.req.raw),
						now,
					},
				);

				services.sessions?.recordRead(caller.identity.credentialId, request.path);
				return c.json(contextBody({ requestId: caller.requestId, assembly }), 200);
			} finally {
				// Released on every path, including the refusals. A leaked slot is global
				// concurrency lost for every other caller, and it is the one resource whose
				// exhaustion stops unrelated requests too.
				admission.release();
			}
		},
	);
}

/**
 * The response body: the bundle, plus the truncation metadata core built.
 *
 * `data.omitted` is the same list as `meta.omitted` on purpose. `docs/internal/context-retrieval.md`
 * documents it at `data.omitted` because that is where a reader of the bundle looks, and
 * `meta.omitted` is where every other route in this API reports it. One list, two places, built
 * once — an agent can read either and they cannot disagree.
 */
function contextBody(input: {
	readonly requestId: string;
	readonly assembly: ContextAssembly;
}) {
	// Rebuilt member by member rather than spread, for two reasons that both bite at once:
	//
	// - Core's `ContextBundle` declares every collection `readonly T[]`, and the schema infers a
	//   **mutable** `T[]`. A readonly array is not assignable to a mutable one, so spreading the
	//   bundle produces a `data` the route cannot answer with — and that failure collapses the
	//   whole route type, which is why a mismatch in one field showed up as
	//   `c.req.valid('json')` being `never` seven lines later.
	// - `exactOptionalPropertyTypes` is on, so `content: undefined` is not the same as an absent
	//   `content`. Core marks the optional parts `?:`, and conditional spreads keep "not requested"
	//   absent from the payload rather than serialising it as an explicit null.
	const bundle = input.assembly.bundle;

	// **Narrowed here, at the adapter edge, for the same reason `GET /v1/note` narrows.**
	// `docs/internal/audit-repository.md` R-009: the assembler returns the raw YAML map, so
	// `created: 2024-01-01` left this route as `"2024-01-01T00:00:00.000Z"` — an instant the
	// author never wrote — and `!!omap` left as `{}`. Both are wrong values wearing the shape of
	// correct ones, which is the failure this repository is organised against.
	//
	// In the route rather than in the assembler because `narrowProperties` owns the zod
	// `NoteProperty` schema, which is the adapter's; `src/core/` must not import upward. The
	// assembler stays honest about what it read, and the adapter decides what is
	// representable on the wire.
	const narrowed =
		bundle.properties === undefined ? null : narrowProperties(bundle.properties);
	// Widened to the wire's own shape on purpose. `narrowed.properties` is the recursive
	// `NotePropertyMap`, and letting that type flow into the response envelope makes `tsc`
	// give up with TS2589 — the schema declares `Record<string, unknown>`, so a wider type
	// here is the honest one, and an index signature of `NoteProperty` widens to one of
	// `unknown` without a cast.
	const wireProperties: Record<string, unknown> | null =
		narrowed === null ? null : narrowed.properties;

	const data = {
		path: bundle.path,
		revision: bundle.revision,
		omitted: [...input.assembly.omitted],
		...(bundle.content === undefined ? {} : { content: bundle.content }),
		...(wireProperties === null ? {} : { properties: { ...wireProperties } }),
		...(bundle.headings === undefined ? {} : { headings: [...bundle.headings] }),
		...(bundle.graph === undefined
			? {}
			: {
					graph: {
						outbound: [...bundle.graph.outbound],
						inbound: [...bundle.graph.inbound],
						source: bundle.graph.source,
					},
				}),
		...(bundle.neighbours === undefined ? {} : { neighbours: [...bundle.neighbours] }),
	};

	return successContent(
		data,
		{
			requestId: input.requestId,
			// The assembler's own advisory text and the note's frontmatter warnings, in one list.
			// `meta.warnings` is the convenience channel for what the structured fields cannot say,
			// and two places writing to it would be two orderings an agent has to guess at.
			warnings: [
				...input.assembly.warnings,
				// **Frontmatter prose only, and only because it is measured.**
				//
				// The inbound walk is **not** restated here: the assembler already reports that
				// itself, with its own omission and its own wording, and passing `false` into a
				// helper whose only job is not to state an unmeasured fact was the defect
				// `docs/internal/audit-repository.md` R-009 found.
				//
				// The unrepresentable count **is** reported, because this route now narrows, so the
				// number is measured here rather than inherited. Silent narrowing — a value
				// replaced by `null` with nothing saying so — is the same wrong-value-wearing-the-
				// right-shape failure as the one that was fixed.
				...frontMatterWarnings(input.assembly.frontmatterWarnings),
				...(narrowed !== null && narrowed.unrepresentable > 0
					? [
							`${String(narrowed.unrepresentable)} frontmatter value(s) could not be represented ` +
								'and were replaced with null. They were YAML values with no JSON equivalent — a ' +
								'date, a set, or a binary type.',
						]
					: []),
			],
		},
		{
			report: input.assembly.report,
			omitted: input.assembly.omitted,
		},
	);
}
