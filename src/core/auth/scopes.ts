/**
 * The canonical credential scope list.
 *
 * ## Why this is a module of its own rather than the toggle registry
 *
 * docs/internal/credentials.md says "scopes are declared per feature in the toggle
 * registry, so the registry is the single source of truth", and check 5 of
 * `task contract:check` used to be written as "every scope referenced by a route
 * or tool exists in the toggle registry". That rule is unsatisfiable, and the
 * reason is structural rather than a matter of taste:
 *
 * - The **core** routes are not features. `GET /v1/capabilities`, note read,
 *   revision read, and audit read need `vault:read`, `links:read`, and
 *   `metadata:read` while every feature toggle stays off. Validating them
 *   against the registry would force the core to invent a fake feature whose
 *   only purpose is to hold three scopes.
 * - The documented list is **wider** than the registry. `metadata:write`,
 *   `links:read`, `tasks:read`, `tasks:write`, `commands:read`, and
 *   `extensions:manage` are in docs/internal/credentials.md and in no toggle, because
 *   the features that will use them have not shipped.
 *
 * So the relationship is inverted: this module *is* the canonical list, and
 * `src/toggles.ts` is validated as a subset of it. That still prevents the
 * registry from inventing a scope — the property the rule was for — without
 * making the core lie about what it is. See `src/contract/audit.ts`,
 * `auditScopes`, and docs/internal/testing.md, "Generated-document tests".
 *
 * ## The doc is the authority, and a test holds the mirror
 *
 * The list below is the fenced block under "Scopes" in docs/internal/credentials.md, in
 * the same order. `tests/contract/contract-check.test.ts` parses that block and
 * asserts it equals this array, which is the same arrangement
 * `src/types.ts` and `ERROR_CODES` already have with docs/internal/api-contract.md: a
 * mirror that is asserted rather than promised, because docs/ was once ahead of
 * the code by two error codes and nothing failed.
 *
 * ## This module is the compiler's opinion too
 *
 * `scopeExtension()` is how a route declares its scopes, and taking `Scope[]`
 * rather than `string[]` turns a typo into a type error at the call site rather
 * than a gate failure later. The gate is still the enforcement — the extension's
 * OpenAPI type is `any`, contributed by `openapi3-ts` — but a route that cannot
 * misspell a scope does not need the gate to catch one.
 *
 * No `obsidian` import: `src/core/` must be buildable and testable with no
 * Obsidian runtime. See AGENTS.md, "Architecture invariants".
 */

/**
 * Every scope that exists. Closed on purpose.
 *
 * A scope that is not here is not a scope. There is no wildcard and no implicit
 * "all scopes" (docs/internal/credentials.md): a credential is minted from an explicit
 * selection, so the set of selectable things has to be enumerable and closed.
 */
export const SCOPES = [
	'vault:read',
	'vault:create',
	'vault:update',
	'vault:delete',
	'metadata:read',
	'metadata:write',
	'search:read',
	'links:read',
	'tasks:read',
	'tasks:write',
	'commands:read',
	'commands:execute',
	'templates:execute',
	'extensions:manage',
] as const;

export type Scope = (typeof SCOPES)[number];

/** Membership test over the canonical list. */
const CANONICAL: ReadonlySet<string> = new Set<string>(SCOPES);

/** Whether a value from an untrusted source — a document, settings, argv — is a scope. */
export function isScope(value: unknown): value is Scope {
	return typeof value === 'string' && CANONICAL.has(value);
}

/**
 * The scopes in `values` that the canonical list does not contain, in the order
 * they appear.
 *
 * Takes the list as a parameter rather than closing over `SCOPES` so the auditor
 * can validate a synthetic list against a synthetic canonical list, which is
 * what makes check 5 testable without editing a registry.
 */
export function unknownScopes(
	values: readonly string[],
	canonical: readonly string[] = SCOPES,
): readonly string[] {
	const known = new Set<string>(canonical);
	return values.filter((value) => !known.has(value));
}

/**
 * The OpenAPI extension a route uses to declare its scopes.
 *
 * An operation-level extension rather than a side table, because the document is
 * the contract: an agent importing `api/openapi.json` should be able to read what
 * a route requires without also reading the source, and a side table is a second
 * place to forget. `openapi3-ts` types `x-` keys as `any`, which is why the gate
 * reads it back out of the parsed document rather than trusting the type.
 */
export const ROUTE_SCOPES_EXTENSION = 'x-scopes';

/** The shape `scopeExtension()` produces, for a route definition. */
export interface RouteScopesExtension {
	readonly [ROUTE_SCOPES_EXTENSION]: readonly Scope[];
}

/**
 * Declare a route's required scopes.
 *
 * Spread into a route definition:
 *
 * ```ts
 * createRoute({ method: 'get', path: '/v1/note', ...scopeExtension('vault:read'), … })
 * ```
 *
 * A route that requires nothing — `GET /v1/capabilities` is reachable without a
 * credential — declares nothing, and the absence is correct rather than a gap.
 * The auditor does not require the extension, because it cannot tell an
 * intentionally public route from a forgotten one; see
 * `docs/internal/agent-tools.md` for the rule an implementation is expected to follow.
 */
export function scopeExtension(...scopes: readonly Scope[]): RouteScopesExtension {
	return { [ROUTE_SCOPES_EXTENSION]: scopes };
}