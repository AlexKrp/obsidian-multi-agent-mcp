/**
 * Shared types for the API surface.
 *
 * Quarantine rule: interfaces for *unstable* Obsidian internals — anything
 * reached through `app.plugins.*` or `app.internalPlugins.*` — do not belong
 * here. They live in `src/integrations/`, one typed adapter per third-party
 * plugin, and nothing else is allowed to touch those internals. See AGENTS.md,
 * "Architecture invariants".
 */

import type { FeatureId } from './toggles.js';

/**
 * Stable, agent-facing error codes. This list mirrors docs/api-contract.md;
 * adding a code here requires adding it there in the same change.
 */
export const ERROR_CODES = [
	'AUTH_REQUIRED',
	'PERMISSION_DENIED',
	'FEATURE_DISABLED',
	'NOTE_NOT_FOUND',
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

/** Codes an agent may usefully retry unchanged. */
const RETRYABLE_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
	'RATE_LIMITED',
	'WRITE_CONFLICT',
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

/** The documented success envelope. Every adapter serialises this shape. */
export interface ResponseMeta {
	readonly request_id: string;
	readonly api_version: string;
	readonly warnings: readonly string[];
}

export interface SuccessEnvelope<T> {
	readonly ok: true;
	readonly data: T;
	readonly meta: ResponseMeta;
}

export interface ErrorBody {
	readonly code: ErrorCode;
	readonly message: string;
	readonly retryable: boolean;
	readonly recovery: RecoveryHint | null;
}

export interface ErrorEnvelope {
	readonly ok: false;
	readonly error: ErrorBody;
	readonly meta: ResponseMeta;
}

export type Envelope<T> = SuccessEnvelope<T> | ErrorEnvelope;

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
}

export const DEFAULT_SETTINGS: PluginSettings = {
	features: [],
	debugLogging: false,
};
