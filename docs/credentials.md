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
  tier: 'admin' | 'scoped' | 'session';
  scopes: Scope[];       // subset of the toggle registry's scopes
  issued_at: number;
  expires_at: number | null;
  revoked_at: number | null;
}
```

Only `token_hash` is persisted. The plaintext token exists once, at creation,
in the response that mints it. `prefix` exists so a human can tell two tokens
apart in the settings list without being able to use either.

## Three tiers

| Tier | Lifetime | Storage | Who holds it |
| --- | --- | --- | --- |
| `admin` | Long-lived | Hashed in plugin data | The human, only |
| `scoped` | Default 30 days, user-chosen | Hashed in plugin data | **Agents** |
| `session` | Default 1 hour | Memory only, gone on reload | Users who refuse agent tokens on disk |

**The invariant: an agent never holds the admin token.**

`scoped` is the primary agent credential. `session` exists for users who will not
put an agent token on disk at all; those users re-mint after every Obsidian
restart, which is a real cost and an acceptable one for them.

### Why the admin token is not the agent credential

An earlier draft specified two tiers — a long-lived admin token that mints
short-lived session tokens held only in memory. That was wrong in practice: it
means every agent must re-authenticate after every Obsidian restart, so the admin
token ends up pasted into agent configuration files. That defeats the entire
purpose of the tiering. Three tiers removes the pressure to leak the root.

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

### Copy MCP client config

For convenience there is a settings action that mints a fresh `scoped` token
scoped to the MCP tool set and copies a ready-made client configuration
snippet, with the URL and token filled in.

The privileged act there is the plugin writing a local file at the user's button
press. It is not an API surface, and it is not reachable by an agent.

Rotating an MCP credential is therefore a button press, rather than instructions
for hand-editing a third-party config file.

## Scopes

Scopes are declared per feature in the toggle registry, so the registry is the
single source of truth. A credential's scopes must be a subset of the scopes
some feature declares.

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

A journal entry:

```json
{
  "seq": 1042,
  "ts": "2026-09-26T14:03:11Z",
  "actor_id": "cred_7f3a",
  "credential_label": "research agent",
  "client_id": "claude-code",
  "session_id": "01JQ8X…",
  "idempotency_key": "018f3c2a-…",
  "request_id": "req_9",
  "operation": "update_file",
  "path": "Projects/Roadmap.md",
  "previous_revision": "sha256:abc",
  "new_revision": "sha256:def",
  "result": "applied",
  "undo_ref": "undo_1042"
}
```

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
  "expires_at": "2026-10-26T12:00:00Z"
}
```

An agent therefore learns what it may do and what things cost in **one round
trip**, instead of discovering its own permissions by trial and error.

## Provisional decisions

Two points were not settled and are recorded here as provisional so they stay
visible rather than buried:

- **`scoped` default expiry** is 30 days. A user may explicitly choose no expiry,
  which the settings UI presents with a warning. A leaked non-expiring token is
  a permanent liability, so the safe default wins.
- **The admin token may serve API traffic**, not only mint. This keeps `curl`
  debugging possible. It is documented as mint-first, and the invariant that
  matters — the admin token never leaves the human's hands — is unaffected
  either way.
