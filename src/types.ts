/**
 * Shared types for the API surface.
 *
 * Quarantine rule: interfaces for *unstable* Obsidian internals — anything
 * reached through `app.plugins.*` or `app.internalPlugins.*` — do not belong
 * here. They live in `src/integrations/`, one typed adapter per third-party
 * plugin, and nothing else is allowed to touch those internals. See AGENTS.md,
 * "Architecture invariants".
 */

/**
 * `BudgetReport` and `OmittedItem` are contract vocabulary, but they are declared
 * in `src/core/budget.ts` beside the accounting that produces them, because that is
 * where they are first needed. Importing them from here closes a module cycle that
 * `import type` erases completely at compile time: there is no runtime edge, and
 * `budget.ts`'s own value import of `ApiError` is unaffected.
 *
 * The alternative — declaring a second copy of `OmittedItem` in this file so the
 * cycle cannot exist — is the failure this repository keeps paying for elsewhere.
 * Two declarations of one contract field is exactly the drift a single declaration
 * prevents, and it would be free to disagree with itself the first time a field is
 * added. See AGENTS.md, "Architecture invariants".
 */
import type { BudgetReport, OmittedItem } from './core/budget.js';
import type { FeatureId } from './toggles.js';
// The bind defaults are one fact, so they are imported rather than restated. A literal
// copied here would be a second published block for the same value, which is exactly
// the drift `src/core/limits.ts` records avoiding when it moved `LIMITS` behind
// `describeLimits()`. `transport.ts` imports nothing at all, so this pulls in no
// runtime and creates no cycle; the layering rule that actually matters — nothing under
// `src/core/` reaches into an adapter — is untouched by it.
import { DEFAULT_BINDING_HOST, DEFAULT_PORT } from './adapters/http/transport.js';

/**
 * Stable, agent-facing error codes. This list mirrors docs/api-contract.md;
 * adding a code here requires adding it there in the same change.
 *
 * The mirror is enforced rather than promised: `tests/unit/error-codes.test.ts`
 * parses the fenced block under "Stable error codes" out of the doc and asserts it
 * equals this array, in order. Drift in either direction — a code added here and
 * forgotten there, a code retired there and left here — fails `task test` instead
 * of being found by an audit a year later.
 */
export const ERROR_CODES = [
	'AUTH_REQUIRED',
	'PERMISSION_DENIED',
	/**
	 * The listener serving this transport is switched off, so the request cannot
	 * reach the API at all.
	 *
	 * Kept distinct from `FEATURE_DISABLED` because the remedy belongs to a
	 * different actor at a different moment: this one is fixed by turning the
	 * listener on in settings, and it is evaluated *before* authentication
	 * (docs/credentials.md, "Check order") so a stale client pointed at a disabled
	 * port is told the port is off instead of being handed a 401 it has no way to
	 * resolve. Kept distinct from nonexistence because the route is registered and
	 * the vault is perfectly reachable the moment the listener is on — a 404 would
	 * send the agent hunting for a missing file that was never the problem.
	 * docs/transport.md, "A disabled transport is not a 404".
	 */
	'TRANSPORT_DISABLED',
	'FEATURE_DISABLED',
	/**
	 * A peer holds an advisory lock on this path, and this write would collide
	 * with the work that peer is doing.
	 *
	 * Kept distinct from `REVISION_CONFLICT`, which is the only code that means
	 * "the content changed under you": the revision precondition still passes here,
	 * the file is exactly what the caller read, and nothing about the write is
	 * wrong. What is wrong is that a named peer is working here now, which
	 * `meta.lock` reports — holder, tier, TTL, and how long the caller waited — so
	 * the collision is legible instead of mysterious. It is the one code whose
	 * remedy is *time*: wait out the peer, or work somewhere else. The lock is
	 * advisory and never gates correctness (docs/concurrency.md, "File locks are
	 * advisory"), so re-reading and retrying is both the bypass and the correct
	 * response.
	 */
	'FILE_LOCKED',
	'NOTE_NOT_FOUND',
	/**
	 * The request named an operation this build does not serve.
	 *
	 * Distinct from `NOTE_NOT_FOUND`, which says a real note is absent. Reusing it here
	 * would tell an agent that the note it asked for does not exist when in truth it
	 * asked for the wrong endpoint — and the agent would go looking for a missing file
	 * that was never the problem. Same class of answer, opposite remedy, so they stay
	 * distinct in the same way `FEATURE_DISABLED` and `TRANSPORT_DISABLED` do.
	 *
	 * The remedy is to read `GET /v1/capabilities`, which lists what this build serves.
	 * Retrying cannot help, and a newer build may serve it.
	 */
	'OPERATION_NOT_FOUND',
	'INVALID_PATH',
	'INVALID_ARGUMENT',
	'REVISION_CONFLICT',
	'PLAN_EXPIRED',
	'WRITE_CONFLICT',
	'RATE_LIMITED',
	'RESULT_LIMIT_EXCEEDED',
	'INTEGRATION_UNAVAILABLE',
	'COMMAND_NOT_ALLOWED',
	'TEMPLATE_NOT_ALLOWED',
	'EXTENSION_NOT_INSTALLED',
	'FILE_TOO_LARGE',
	'UNSUPPORTED_MEDIA_TYPE',
	'INTERNAL_ERROR',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/**
 * Codes an agent may usefully retry unchanged.
 *
 * Membership means "the identical request is worth sending again" — never
 * "retry until something changes". `FILE_LOCKED` is here because a held lock is
 * released on its own schedule, so an unchanged retry genuinely can succeed, and
 * `retryable: true` is what docs/api-contract.md specifies for it.
 *
 * `TRANSPORT_DISABLED` is deliberately absent, and its absence is the point: the
 * request is not going to succeed by being sent again, because nothing about the
 * request will change the setting. Marking it retryable would invite a client into
 * a loop whose only exit is a human opening the settings tab, which is what
 * `retryable: false` plus a `wait`/`enable_transport` recovery hint is for.
 */
const RETRYABLE_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
	'RATE_LIMITED',
	'WRITE_CONFLICT',
	'FILE_LOCKED',
	'INTERNAL_ERROR',
]);

/**
 * A machine-actionable next step. This is what lets an agent recover from a
 * failure without guessing: the error names the operation and the arguments to
 * retry with.
 */
export interface RecoveryHint {
	readonly action: string;
	readonly tool?: string;
	readonly parameters?: Readonly<Record<string, unknown>>;
}

export interface ApiErrorOptions {
	readonly retryable?: boolean;
	readonly recovery?: RecoveryHint;
	readonly details?: Readonly<Record<string, unknown>>;
}

/**
 * The only error type that may cross the core boundary into an adapter.
 *
 * Adapters map this to their own transport shape; they never invent codes. A
 * message must never carry a stack trace, a file-system path outside the vault,
 * or a raw third-party error string.
 */
export class ApiError extends Error {
	readonly code: ErrorCode;
	readonly retryable: boolean;
	readonly recovery: RecoveryHint | null;
	readonly details: Readonly<Record<string, unknown>> | null;

	constructor(code: ErrorCode, message: string, options: ApiErrorOptions = {}) {
		super(message);
		this.name = 'ApiError';
		this.code = code;
		this.retryable = options.retryable ?? RETRYABLE_CODES.has(code);
		this.recovery = options.recovery ?? null;
		this.details = options.details ?? null;
	}
}

export function isApiError(value: unknown): value is ApiError {
	return value instanceof ApiError;
}

/**
 * The documented envelope metadata every response carries.
 *
 * This is the *core* metadata: correlation, version, and human-legegible warnings.
 * It says nothing about how much of the answer arrived, which is deliberate —
 * `ContentMeta` below adds exactly that, and nothing here has to change to allow
 * it. See docs/api-contract.md, "Response envelope".
 */
export interface ResponseMeta {
	readonly request_id: string;
	readonly api_version: string;
	readonly warnings: readonly string[];
}

/**
 * Truncation metadata, required on every content-bearing response.
 *
 * ## Why this extends `ResponseMeta` instead of replacing it
 *
 * Some responses carry nothing a budget could truncate: capabilities, health, a
 * single revision. Declaring `truncated: false` on those would be a field that can
 * never vary, and a field that cannot vary is not information — it teaches an agent
 * to read `truncated` without checking whether it was there. Extending keeps the
 * core response exactly the three fields it has always had, which is what makes
 * this additive instead of a contract change.
 *
 * ## Why every field here is required rather than optional
 *
 * This is the second priority of the repository made into a type. Every byte
 * returned is spent from an agent's context window, and an agent that cannot tell a
 * complete answer from a partial one will confidently report a half-answer as a
 * whole one. So `truncated`, `returned_bytes`, `budget`, and `omitted` are not
 * "present when relevant" — they are part of the shape, and an envelope that
 * omits them does not typecheck. `tests/unit/envelope.test.ts` proves that with
 * `@ts-expect-error` cases, which means `task typecheck` fails rather than the
 * defect surviving until a consumer reads it.
 *
 * `omitted` is an empty array when nothing was dropped, never absent: "I dropped
 * nothing" and "this response never said" are different answers, and only the first
 * one is honest.
 *
 * ## `next_cursor` is absent, never null
 *
 * An absent key and `"next_cursor": null` both mean "no more pages", so the null
 * form spends about twenty bytes per content response to say nothing — which is the
 * opposite of the point of a byte budget. It is also weaker: with `exactOptionalPropertyTypes`
 * on, `next_cursor?: string` means *a string or nothing*, so a client that writes
 * `meta.next_cursor ?? 'first'` gets a cursor that is guaranteed to be a real one,
 * whereas a `string | null` field invites a client to treat a null as a value to
 * echo back. `src/core/budget.ts` made the same call for `OmittedItem.relation`, and
 * the two agree. Note that docs/search.md currently shows `null` in its example; see
 * the divergence recorded in the envelope builder.
 *
 * See docs/api-contract.md, "Pagination, limits, and truncation".
 */
export interface ContentMeta extends ResponseMeta {
	/**
	 * Whether this response is a partial answer: something the caller asked for
	 * did not fit, and is named in `omitted` or reachable through `next_cursor`.
	 *
	 * Never caller-supplied. `src/core/envelope.ts` derives it from the omission
	 * list and the cursor, so a response cannot claim to be truncated while naming
	 * nothing it dropped.
	 */
	readonly truncated: boolean;
	/** Bytes actually serialised into `data`. Never negative, never over `budget.requested_bytes`. */
	readonly returned_bytes: number;
	/** What was requested against what was returned, in both units. */
	readonly budget: BudgetReport;
	/** Every candidate that was not returned, each with the reason it was dropped. */
	readonly omitted: readonly OmittedItem[];
	/**
	 * Where the rest of the result set starts. Absent when this response is the
	 * last page, and absent rather than `null` — see above.
	 *
	 * Opaque to the caller: echo it back verbatim and never parse it. See
	 * `src/core/cursor.ts`.
	 */
	readonly next_cursor?: string;
}

export interface SuccessEnvelope<T> {
	readonly ok: true;
	readonly data: T;
	readonly meta: ResponseMeta;
}

/**
 * A success response that carries content, and therefore a budget.
 *
 * ## The guarantee, and where it actually comes from
 *
 * A value of this type cannot be built without `truncated`, `returned_bytes`,
 * `budget`, and `omitted`, because `meta` is `ContentMeta` and those four fields are
 * required in it. Handing `success()`'s output to something expecting a
 * `ContentEnvelope` does not typecheck either.
 *
 * That guarantee is stated on *this* interface rather than on `Envelope` for a
 * structural reason worth recording: TypeScript cannot tell whether an arbitrary
 * `T` is content-bearing, so a union like `SuccessEnvelope<T> | ContentEnvelope<T>`
 * narrows nothing and rejects nothing — it would let the incomplete arm stand for
 * content, which is precisely the case worth preventing. Declaring the narrower type
 * and building it through one function is the version that actually bites.
 */
export interface ContentEnvelope<T> {
	readonly ok: true;
	readonly data: T;
	readonly meta: ContentMeta;
}

/**
 * Any success envelope, whether or not it carries content.
 *
 * The union discriminates on the presence of `meta.truncated`, so a caller that
 * genuinely does not know which kind it holds can narrow with `'truncated' in
 * meta`. Narrowing is required rather than optional: reading `meta.truncated`
 * without it is a type error, which is the intended behaviour for a field that
 * only some responses carry.
 */
export type SuccessResponse<T> = SuccessEnvelope<T> | ContentEnvelope<T>;

export interface ErrorBody {
	readonly code: ErrorCode;
	readonly message: string;
	readonly retryable: boolean;
	readonly recovery: RecoveryHint | null;
}

/**
 * A failure. It carries `ResponseMeta`, never `ContentMeta`: an error body has no
 * content, so there is nothing to truncate and `truncated: false` would be the only
 * truthful value it could ever hold.
 *
 * (`meta.lock` will join this on both success and failure once file locks ship, so
 * contention stays legible whichever way the request went. That field belongs with
 * the lock feature, not here.)
 */
export interface ErrorEnvelope {
	readonly ok: false;
	readonly error: ErrorBody;
	readonly meta: ResponseMeta;
}

export type Envelope<T> = SuccessResponse<T> | ErrorEnvelope;

/** The API version this build speaks. */
export const API_VERSION = 'v1';

/**
 * Persisted plugin settings.
 *
 * Secrets are deliberately absent. Nothing in this interface may hold an API
 * key, a TLS private key, or any other credential: those are stored outside
 * synced plugin data. See AGENTS.md, "Security defaults".
 */
export interface PluginSettings {
	/** Ids of the features the user has explicitly enabled. Everything else is off. */
	readonly features: FeatureId[];
	/** Emit developer-console diagnostics. Off by default, per the plugin guidelines. */
	readonly debugLogging: boolean;
	/**
	 * Whether the REST listener starts at all.
	 *
	 * **Off by default, and that is a security decision rather than a convenience one.**
	 * docs/transport.md's two axes both default to off, and an API that begins listening
	 * the moment a plugin is installed is an API the user did not ask for. Enabling it is
	 * the deliberate act.
	 */
	readonly restEnabled: boolean;
	/** Address to bind. Loopback by default; anything else is refused without TLS. */
	readonly restHost: string;
	/** Port to bind. `DEFAULT_PORT` rather than an ephemeral port, so the address is stable. */
	readonly restPort: number;
}

export const DEFAULT_SETTINGS: PluginSettings = {
	features: [],
	debugLogging: false,
	restEnabled: false,
	restHost: DEFAULT_BINDING_HOST,
	restPort: DEFAULT_PORT,
};
