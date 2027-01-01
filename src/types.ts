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
 * where they are first needed — and re-exporting them here is a *convenience*, not the
 * thing that closed the cycle.
 *
 * The cycle was `budget.ts → types.ts` for `ApiError`, which has now moved to
 * `src/errors.ts`. So this barrel is re-exported **from** rather than depended on **by**
 * the module whose vocabulary it carries: `budget.ts` imports nothing from here, and the
 * two-way edge is gone.
 *
 * Declaring a second copy of `OmittedItem` here would have avoided the cycle too, and is
 * the failure this repository keeps paying for elsewhere — two declarations of one contract
 * field, free to disagree the first time a field is added. See AGENTS.md, "Architecture
 * invariants".
 */
import type { BudgetReport, OmittedItem } from './core/budget.js';
import type { RoleCredential } from './core/auth/credentials.js';
import type { FeatureId } from './toggles.js';
// The bind defaults are one fact, so they are imported rather than restated. A literal
// copied here would be a second published block for the same value, which is exactly
// the drift `src/core/limits.ts` records avoiding when it moved `LIMITS` behind
// `describeLimits()`. `transport.ts` imports nothing at all, so this pulls in no
// runtime and creates no cycle; the layering rule that actually matters — nothing under
// `src/core/` reaches into an adapter — is untouched by it.
import { DEFAULT_BINDING_HOST, DEFAULT_PORT } from './adapters/http/transport.js';

/**
 * The error vocabulary — `ERROR_CODES`, `ErrorCode`, `ApiError`, `isApiError`,
 * `RecoveryHint`, `ApiErrorOptions` — lives in `src/errors.ts` and is re-exported here so
 * the 23 modules that import `ApiError` from this barrel are unaffected.
 *
 * Re-exported rather than moved outright because a barrel is a legitimate convenience; what
 * was illegitimate was `src/core/budget.ts` *depending* on this barrel while this barrel
 * re-exported from `budget.ts`. That edge is now one-directional. See `errors.ts` for the
 * cycle it closed.
 */
export {
	ApiError,
	ERROR_CODES,
	isApiError,
	type ApiErrorOptions,
	type ErrorCode,
	type RecoveryHint,
} from './errors.js';

// Imported as well as re-exported, because `ErrorBody` below names both types. A re-export
// alone binds nothing in this file's scope.
import type { ErrorCode, RecoveryHint } from './errors.js';


/**
 * The documented envelope metadata every response carries.
 *
 * This is the *core* metadata: correlation, version, and human-legegible warnings.
 * It says nothing about how much of the answer arrived, which is deliberate —
 * `ContentMeta` below adds exactly that, and nothing here has to change to allow
 * it. See docs/internal/api-contract.md, "Response envelope".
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
 * the two agree. Note that docs/internal/search.md currently shows `null` in its example; see
 * the divergence recorded in the envelope builder.
 *
 * See docs/internal/api-contract.md, "Pagination, limits, and truncation".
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
 * Secrets are deliberately absent, because this file may sync. Nothing here may hold a
 * token, a TLS private key, or any other secret; a role credential is saved as a hash.
 * See AGENTS.md, "Security defaults".
 */
export interface PluginSettings {
	/** Ids of the features the user has explicitly enabled. Everything else is off. */
	readonly features: FeatureId[];
	/** Emit developer-console diagnostics. Off by default, per the plugin guidelines. */
	readonly debugLogging: boolean;
	/** Keep a line for every request on this computer. On by default: a log started after a problem does not explain it. */
	readonly requestLog: boolean;
	/** While the server is on, keep Obsidian fast when its window cannot be seen. Off by default: it can use more battery and processor time. */
	readonly backgroundSpeed: boolean;
	/**
	 * Whether the REST listener starts at all.
	 *
	 * **Off by default, and that is a security decision rather than a convenience one.**
	 * docs/internal/transport.md's two axes both default to off, and an API that begins listening
	 * the moment a plugin is installed is an API the user did not ask for. Enabling it is
	 * the deliberate act.
	 */
	readonly restEnabled: boolean;
	/** Whether `/mcp` is served, on the same port. Off by default, like REST. */
	readonly mcpEnabled: boolean;
	/** Address to bind. Loopback by default; anything else is refused without TLS. */
	readonly restHost: string;
	/** Port to bind. `DEFAULT_PORT` rather than an ephemeral port, so the address is stable. */
	readonly restPort: number;
	/** Role credentials, hashed. Here so that every settings save carries them. */
	readonly credentials: readonly RoleCredential[];
}

export const DEFAULT_SETTINGS: PluginSettings = {
	features: [],
	debugLogging: false,
	requestLog: true,
	backgroundSpeed: false,
	restEnabled: false,
	mcpEnabled: false,
	restHost: DEFAULT_BINDING_HOST,
	restPort: DEFAULT_PORT,
	credentials: [],
};
