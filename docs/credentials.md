# Credentials

How a caller proves who it is, what it may do, and how the API attributes its
actions. This document is the contract for authentication, authorization, and
identity. It complements [security.md](security.md), which covers the
transport-level threat model.

## Threat model

This is a **local, single-user** plugin. There is no multi-tenancy. The parties
worth defending against are:

- A compromised, misbehaving, or prompt-injected agent on the same machine
- A hostile web page the user visits
- Another local process
- Plain user error

None of these are addressed by letting an agent choose its own scopes. The
defence that matters is **blast-radius control**: a read-only research agent
should be physically incapable of deleting anything.

## The credential record

A credential is a record, not a string.

```ts
interface Credential {
  id: string;            // "cred_7f3a" — the swarm isolation key, never the token
  token_hash: string;    // sha256 of the secret. The secret is shown once
  prefix: string;        // "aic_7f3a" — display only, cannot authenticate
  label: string;         // "research agent", "claude code"
  tier: 'scoped' | 'session';
  scopes: Scope[];       // subset of src/core/auth/scopes.ts, see "Scopes"
  issued_at: number;
  last_used_at: number | null;  // drives the "unused credential" cleanup view
  expires_at: number | null;
  revoked_at: number | null;
}
```

`last_used_at` is stamped on every authenticated request. It is cheap, and it
makes the settings list actionable: a credential unused for forty days is a
credential to revoke. It also gives the "expiring this week" view teeth.

Only `token_hash` is persisted. The plaintext token exists once, at creation,
in the response that mints it. `prefix` exists so a human can tell two tokens
apart in the settings list without being able to use either.

## Two tiers

| Tier | Lifetime | Storage | Who holds it |
| --- | --- | --- | --- |
| `scoped` | Default 30 days, user-chosen | Hashed in plugin data | **Agents.** The only kind of API credential |
| `session` | Default 1 hour | Memory only, gone on reload | Users who refuse agent tokens on disk |

`scoped` is the primary credential. `session` exists for users who will not put
an agent token on disk at all; those users re-mint after every Obsidian restart,
which is a real cost and an acceptable one for them.

A user who needs every scope mints a `scoped` token and selects all of them.
That is explicit, labelled in the credentials list, and revocable — better than
a hidden tier with more power.

## There is no admin token

**There is no admin credential, and no credential can create, revoke, or modify
another credential over the API.** Credential management is a capability of the
local settings UI, not an API operation.

An earlier draft specified a long-lived admin token that minted short-lived
scoped tokens. It was removed for two reasons, in order:

1. **It had no job.** Once the token issuance endpoint was removed, the admin
   token's remaining powers were minting, revoking, and calling the API with all
   scopes. The first two happen in the settings UI. The third is *worse* than a
   scoped token, not better, because it adds no capability to the API surface.
2. **The guarantee it provided was behavioural, not structural.** "The admin
   token never leaves the human's hands" is a rule someone has to keep. "There
   is no admin token to leak" is a property of the design.

The settings UI runs inside Obsidian and reads plugin state directly; it does not
need a credential to manage credentials, because it is not talking to the API. And
no route reaches the settings UI, so an agent has no path to it either.

### Why there is no `credentials:write` scope

A scope permitting credential creation would be self-escalating: an agent
holding it could mint itself a wider token and continue. That is the reference
project's god-token failure in a different costume. Since the settings UI is the
only minting path, the escalation hole does not exist rather than being
restricted.

## There is no token issuance endpoint

An agent **cannot** obtain a credential at runtime. Not over HTTP, not over MCP.
If self-registration were possible, a compromised agent would simply mint itself
`vault:delete`, and access control would be decorative.

## There is no token issuance endpoint

An agent **cannot** obtain a credential at runtime. Not through HTTP, not through
MCP. If self-registration were possible, a compromised agent would simply mint
itself `vault:delete`, and access control would be decorative.

The only path to a new credential is the human acting in the Obsidian settings
tab:

1. Open Settings → Agentic Obsidian → Credentials
2. Choose a label and a scope set
3. Click create
4. The token is displayed **once** and copied into the agent's own configuration
5. It can be revoked at any time, immediately

The scope picker groups scopes by the feature they unlock, so it is visible what
each one buys rather than presenting a flat list of strings.

### Copy MCP client config

For convenience there is a settings action that mints a fresh `scoped` token
scoped to the MCP tool set and copies a ready-made client configuration
snippet, with the URL and token filled in.

The privileged act there is the plugin writing a local file at the user's button
press. It is not an API surface, and it is not reachable by an agent.

Rotating an MCP credential is therefore a button press, rather than instructions
for hand-editing a third-party config file.

## Scopes

The canonical list is `src/core/auth/scopes.ts`, and it is the list under
**Scopes** below verbatim. A credential's scopes must be a subset of it.

```text
vault:read        vault:create      vault:update      vault:delete
metadata:read     metadata:write
search:read
links:read
tasks:read        tasks:write
commands:read     commands:execute
templates:execute
extensions:manage
```

The toggle registry declares which scopes a *feature* needs, and
`task contract:check` holds the registry to this list rather than the other way
round. The relationship is not symmetric, and the reason is worth stating because
an earlier draft of this document said the registry was the single source of
truth:

- The **core** routes are not features. Note read, revision read, audit read, and
  the link and property reads need `vault:read`, `links:read`, and
  `metadata:read` while every feature toggle stays off. Validating them against
  the registry would force the core to invent a fake feature whose only purpose is
  to hold three scopes.
- The list is **wider** than the registry on purpose. `metadata:write`,
  `links:read`, `tasks:read`, `tasks:write`, `commands:read`, and
  `extensions:manage` belong to features that have not shipped, and a scope no
  credential can hold today is still a scope the user must be able to select for
  one that ships tomorrow.

What that still prevents is the thing the rule existed for: the registry cannot
invent a scope that nothing can hold.

A route declares the scopes it requires in its own schema, as an operation-level
`x-scopes` extension, so an agent reading the generated document learns what a
route needs without also reading the source. `scopeExtension()` in
`src/core/auth/scopes.ts` is how a route writes it, and it takes the `Scope` union
so a misspelled scope is a type error at the call site rather than a gate failure
later.

A credential is minted with the union of the scopes the user selected. There is
no implicit `*` scope, and no way to express "all scopes" other than selecting
them all.

## Check order

Every request, on every transport, in this order:

```text
1. transport enabled?   -> 503 TRANSPORT_DISABLED   fix: turn on the listener
2. authenticate         -> 401 AUTH_REQUIRED        fix: use a valid token
3. feature gate         -> FEATURE_DISABLED         fix: user enables the feature
4. scope check          -> 403 PERMISSION_DENIED    fix: mint a wider token
```

The order is deliberate and each step's remedy belongs to a different actor.

- **Transport before auth.** A stale client pointed at a disabled listener must
  not receive a 401 it cannot act on.
- **Feature gate before scope.** If a feature is off, a token with perfect
  scopes still cannot use it. Reporting `PERMISSION_DENIED` would send the agent
  to obtain a wider token when the actual fix is the user flipping a toggle.
  Feature state is already public through `GET /v1/capabilities`, so checking it
  first discloses nothing.

A disabled feature is never reported as a 404, and a disabled transport is never
reported as a 404. Both are recoverable conditions with named remedies, and both
carry a `recovery` hint.

## Authentication mechanics

```text
1. Extract  Authorization: Bearer <token>
2. Hash the presented token with sha256
3. Look up by hash, then timingSafeEqual against the stored hash
4. Unknown, expired, or revoked -> 401 AUTH_REQUIRED
5. Attach the identity to the request context:
     { credential_id, label, tier, scopes }
```

Hashing before comparison means a length difference cannot be observed. The
presented token is never logged, at any severity, including in failure paths.
Authentication failures are journalled as counts only.

## The credential id is the swarm isolation key

The identity attached in step 5 is not just an authorization result. It is the
key every swarm mechanism buckets by:

- the per-credential rate bucket and file-read budget
- the per-credential concurrency slot
- the `actor_id` recorded in the change journal
- attribution in diagnostics

This is why a single shared token is not merely inelegant but structurally
incapable of fairness: with no credential id, there is no unit to divide by, so
ten agents compete for one global limit and the loudest wins. See
[concurrency.md](concurrency.md).

## Attribution

Agents should identify themselves, but **not all identity is trustworthy, and the
API does not pretend otherwise.**

| Field | Source | Trust |
| --- | --- | --- |
| `actor_id` | The credential, server-side | Trustworthy |
| `credential_label` | The credential | Trustworthy |
| `client_id` | Agent header `X-Client-Id` | Untrusted hint |
| `session_id` | Agent header `X-Session-Id` | Untrusted hint |
| `request_id` | Server-generated, always | Trustworthy |
| `idempotency_key` | Agent, on writes | Untrusted but load-bearing |

**The API never accepts `actor_id` from the request.** If an agent could set it
freely, "which agent changed this" would be unanswerable and revocation would
mean nothing. The agent's self-declared identity is recorded alongside, clearly
marked as a hint.

A journal entry, in the shape `src/core/journal.ts` actually produces. The
route publishes core's field names unchanged: a route that reshaped the entry
would create a second vocabulary for the same fact.

```json
{
  "sequence": 1042,
  "at": 1789911791000,
  "operation": "write_applied",
  "actor": {
    "actor_id": "cred_7f3a",
    "tier": "scoped",
    "client_id": "claude-code",
    "session_id": "01JQ8X…"
  },
  "path": "Projects/Roadmap.md",
  "result": "accepted",
  "code": null,
  "detail": {
    "previous_revision": "sha256:abc",
    "new_revision": "sha256:def",
    "idempotency_key": "018f3c2a-…"
  }
}
```

`sequence` is monotonic and gapless, assigned under the caller's own
synchronous block. `at` is epoch milliseconds supplied by the caller rather
than read from a clock, so a journal entry is reproducible under test.

Write-specific facts live in `detail` rather than in fixed top-level fields.
That is deliberate: the journal must be able to record a rejected request, which
has no previous or new revision, and a shape with nullable revision columns
invites a reader to treat "absent" as "unchanged". A fact that does not apply to
an operation is absent from its `detail`, not null in a column.

`actor.actor_id` is server-side. `client_id` and `session_id` are recorded
because they are useful for debugging and are agent-supplied, which is why they
sit inside `actor` rather than beside it.

## Discovery

`GET /v1/capabilities` is reachable without a credential and reports server
state: core capabilities, feature availability, transports, and limits. When the
request is authenticated it additionally reports a `caller` block:

```json
"caller": {
  "credential_id": "cred_7f3a",
  "label": "research agent",
  "tier": "scoped",
  "scopes": ["vault:read", "search:read"],
  "last_used_at": "2026-09-26T14:02:58Z",
  "expires_at": "2026-10-26T12:00:00Z"
}
```

An agent therefore learns what it may do and what things cost in **one round
trip**, instead of discovering its own permissions by trial and error.

## Credential-label disclosure

An agent that probes paths can learn that a credential labelled *research agent*
exists, because `caller` and the settings list are both visible. Labels and
identifiers are not secrets and the user curated them, so this is accepted — but
it is a deliberate disclosure rather than an accident, and it would need
revisiting in any multi-user deployment.

## Scope escalation

An agent that hits `PERMISSION_DENIED` cannot widen its own access. The recovery
hint tells it what to ask the user for, in human terms:

```json
"recovery": {
  "action": "mint_credential",
  "scopes": ["vault:update"],
  "instructions": "Ask the user to create a credential with these scopes in Obsidian settings → Agentic Obsidian → Credentials."
}
```

The agent can then report precisely what is missing rather than a bare denial.

An in-app escalation prompt — a modal raised when an agent requests a wider
scope — is an open decision, not a commitment. It would be a pending-approval
state machine, and at the current scale a manual mint covers the case. See
[open-decisions.md](open-decisions.md).

## When credential management returns

Post-MVP, if automation genuinely needs it, the answer is **not** a bearer token
in the same store. A `credentials:write` scope is self-escalating by
construction, and an admin token reintroduces the exact defect the two-tier model
removed.

The viable anchors are a local transport trust anchor — a Unix socket or named
pipe that never crosses the network — or a single-use pairing code shown in the
UI that exchanges for a short-lived management token.

Programmatic credential management is a recorded rejected option for now; see
[open-decisions.md](open-decisions.md).
