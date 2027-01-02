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

A credential is a record, not a string. This is a role credential as saved, from
`src/core/auth/credentials.ts`. A session is a smaller in-memory record that points at it.

```ts
interface RoleCredential {
  id: string;            // "cred_7f3a…", never the token
  token_hash: string;    // sha256 of the secret. The secret is shown once
  prefix: string;        // "aic_7f3a", display only, cannot authenticate
  label: string;         // "research agent", "claude code"
  role: 'reader' | 'writer' | 'lead';
  scopes: Scope[];       // copied from the role when created, see "Roles"
  issued_at: number;
  last_used_at: number | null;  // when it last opened a session
  expires_at: number | null;
}
```

A role credential's `last_used_at` is stamped when it opens a session, which is its only
use. It makes the settings list actionable: a credential unused for forty days is a
credential to revoke. A session's is stamped on every authenticated request.

Revoking deletes the record. The journal keeps the id. A saved record that is malformed is
ignored, never repaired, so a damaged expiry cannot become "never expires".

For a role credential only `token_hash` is persisted; a session is never
written to disk at all. A plaintext token exists once, when it is created. `prefix` exists so a human can tell two tokens
apart in the settings list without being able to use either.

## Two kinds: role and session

There are two kinds of credential and nothing else. A person creates the first; the
plugin creates the second.

| Kind | Published `tier` | Created by | Lifetime | Storage | What it can do |
| --- | --- | --- | --- | --- | --- |
| **Role** | `scoped` | A person, in settings | Default 30 days | Hashed in plugin data | Open sessions. Nothing else |
| **Session** | `session` | The plugin, automatically, when an agent session connects | Ends after 1 hour unused | Memory only, gone on reload | Use the vault, with its role's scopes |

`scoped` and `session` are the names already in the published contract, so they stay.

**Sessions exist for visibility.** Every vault read and write belongs to exactly one
agent session, so "which agent changed this, and in which run?" always has an answer. That
is why a role credential cannot touch the vault directly: work done with one would
belong to no session.

### Roles

| Role | Scopes | Typical holder |
| --- | --- | --- |
| `reader` | `vault:read`, `metadata:read`, `search:read`, `links:read` | Research and review agents |
| `writer` | Everything in `reader`, plus `vault:create`, `vault:update`, `vault:delete`, `metadata:write` | Agents that edit notes |
| `lead` | The same as `writer`, but each session only reads until the user allows it to change notes | A main session that starts subagents |

- **Roles are fixed, and there is no per-token scope picker.** The user picks a role
  and a label. Fewer choices means fewer over-wide tokens.
- **A `lead` adds no power over a `writer`.** It exists because all agents of an MCP client share one
  credential, so with a `writer` a subagent that leaves its session out can change notes. With a `lead` it
  can only read. See [Rights for each subagent](#rights-for-each-subagent).
- **A `writer` can delete only while the "Delete notes" switch is on**, and it is off by default. A
  deleted note goes to the trash and can be undone.
- **A `writer` can use templates only while the "Templates" switch is on**, and it is off by default. See
  [security.md](security.md#templates-are-programs). `templates:execute` is reserved and used by nothing.
- **No role can run commands.** That feature has not shipped.
- **Scopes are copied into the role credential when it is created.** A later change to a
  role never widens a token that already exists. A `writer` created before Phase 4 cannot delete.

### How a session opens

- **MCP:** the client's config holds the role credential, and every `/mcp` request carries it.
  A tool called without `session` opens one and names it in a warning, and the agent passes that
  id on every later call. `open_session` does the same for an agent that wants a name the user can
  recognise. The id is a name, not a secret: it works only together
  with the role credential that opened it. An unknown, ended, or foreign id is
  refused with one answer, `AUTH_REQUIRED` and an `open_session` hint. The token
  `POST /v1/sessions` returns never appears in an MCP result, because an agent's
  transcript would keep it.
- **HTTP:** the client calls `POST /v1/sessions` once with the role credential and uses
  the returned token from then on. A missing token, a wrong one, an ended session, and a
  role credential on any other authenticated route are all refused identically: with
  `AUTH_REQUIRED` and an `open_session` recovery hint.

A client may send a name for the session, such as `lead` or `research-2`. It is shown
and journalled as an untrusted hint, never used to decide anything.

### What a session can never do

- **Gain power.** It never holds more than its role credential, and only the user can answer a `lead`
  session that asks to change notes.
- **Pass on more than it has.** A session may open others, but only one level deep, and never with more rights.
- **Outlive its role credential.** Revoking or expiring the role ends its sessions on
  their next request.

At most **30 sessions** may be live per role credential, so that a team whose short agents come and go, and
crashed ones, do not lock out new ones while they time out. An agent that never passes its id on cannot fill
them: after five sessions that no agent has named, calls without one share those five. At the cap, the stalest session
is ended to make room if it has been unused for **ten minutes**; an agent ended this way
opens another. If none is that old, the next one is refused with `RATE_LIMITED`. Without a cap, one agent could open sessions to multiply its own
read budget. Both numbers are provisional.

### Rights for each subagent

One MCP client has one connection and one credential. The main session still gives each subagent its own rights,
by opening the subagent's session and putting the id in its task:

1. The user creates a `lead` credential for the client.
2. The main session calls `open_session` with a name and `rights: "write"`. The answer says
   `waiting_for_user: true`, and Obsidian shows a notice with **Allow** and **Don't allow**. The settings tab shows
   the same question. Until the answer, the session only reads.
3. It calls `open_session` again with its own `session`, once per subagent, with `rights` and, for a writer, a `folder`.

| | A session opened by another one |
| --- | --- |
| Rights | `read` unless `rights: "write"` is asked for, and never more than its opener has now |
| Folder | Limits changes, not reading or searching. It must lie inside the opener's own |
| Deleting | Never, so it cannot undo a note it created either |
| Opening others | Never |
| End | With its opener, whose session its use keeps alive |

- **Asking needs a name**, because the user reads who asks. The agent chose that name, and the notice says so.
- **One question at a time per credential**, and none for ten minutes after a no.
- **No refusal says "retry later".** An agent is told to tell the user and stop, or to report to its main session,
  so that it does not ask in a loop.
- **Nothing over HTTP or MCP can answer the question.** The answer is journalled as `session_decided`.
- **A session that has ended is refused**, never replaced by a new one outside its main session's limits.

**This guards against mistakes, not against a hostile agent.** All agents of one client hold the same credential, and
a session id is a name, not a secret. A subagent that learns the id of its main session can use it. Agents that
must be kept apart for certain need separate credentials in separate clients.

### Agents may share a role credential

Three writers can hold the same role credential, because each still gets its own
session, scan slot, and journal identity. Use separate role credentials only when they
should be revocable separately.

**One limit on visibility:** a session is whatever id the agent passes, so two agents
that share an id look like one. MCP subagents share a connection but not a session: each
gets its own. Agents that share an id share its rights too.

### What the user sees

The settings tab lists live sessions: role label, session name, started, last used,
the counts of reads and changes, and the last note opened, with a button to end each one. Ended sessions leave the
list; their history stays in the journal, whose entries carry both the session id and
the id of the role credential behind it.

**Not every read is journalled.** The journal records session starts, context
reads, refusals, and writes. An ordinary note read or search only moves the session's
counters, because logging each one would bury the writes. After a session ends, the
[request log](security.md#request-log) still has a line for each of its requests, for 14 days.

## There is no admin token

**There is no admin credential, and no credential can create, revoke, or modify a role
credential over the API.** Managing role credentials is a capability of the
local settings UI, not an API operation.

An earlier draft specified a long-lived admin token that minted short-lived
tokens. It was removed for two reasons, in order:

1. **It had no job.** Once the token issuance endpoint was removed, the admin
   token's remaining powers were minting, revoking, and calling the API with all
   scopes. The first two happen in the settings UI. The third is *worse* than a
   role credential, not better, because it adds no capability to the API surface.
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
only way to create a role credential, the escalation hole does not exist rather than being
restricted.

## Only a person can grant access

Opening a session is not self-registration. It exchanges access a person already
granted for a shorter-lived identity with the same scopes or fewer. A compromised agent
gains nothing by opening one.

What an agent **cannot** do, over HTTP or MCP, is create a role credential. If it could,
it would simply mint itself `vault:delete`, and access control would be decorative. The
only path to a role credential is a person acting in the Obsidian settings tab:

1. Open Settings → Multi-Agent MCP → Credentials
2. Choose a label and a role
3. Click create
4. The token is displayed **once** and copied into the agent's own configuration
5. It can be revoked at any time, immediately, along with every session it opened

### Copy MCP client config

For convenience there is a settings action that mints a fresh role
credential, `reader` unless the user picks `writer`, and copies a ready-made client configuration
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
- The list is **wider** than the registry on purpose. `links:read`, `tasks:read`, `tasks:write`, `commands:read`, and
  `extensions:manage` belong to features that have not shipped, and a scope no
  credential can hold today is still a name reserved for the role that gains it
  tomorrow.

What that still prevents is the thing the rule existed for: the registry cannot
invent a scope that nothing can hold.

A route declares the scopes it requires in its own schema, as an operation-level
`x-scopes` extension, so an agent reading the generated document learns what a
route needs without also reading the source. `scopeExtension()` in
`src/core/auth/scopes.ts` is how a route writes it, and it takes the `Scope` union
so a misspelled scope is a type error at the call site rather than a gate failure
later.

A credential's scopes are exactly its role's. There is no implicit `*` scope and no
role that holds every scope.

## Check order

Every request, on every transport, in this order:

```text
1. transport enabled?   -> 503 TRANSPORT_DISABLED   fix: turn on the listener
2. authenticate         -> 401 AUTH_REQUIRED        fix: use a valid token
3. feature gate         -> FEATURE_DISABLED         fix: user enables the feature
4. scope check          -> 403 PERMISSION_DENIED    fix: mint a wider role
```

The order is deliberate and each step's remedy belongs to a different actor.

- **Transport before auth.** A stale client pointed at a disabled listener must
  not receive a 401 it cannot act on.
- **Feature gate before scope.** If a feature is off, a token with perfect
  scopes still cannot use it. Reporting `PERMISSION_DENIED` would send the agent
  to obtain a wider role when the actual fix is the user flipping a toggle.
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

## The session id is the per-agent isolation key

The identity attached in step 5 is not just an authorization result. It is the
key every concurrency control buckets by:

- the per-credential rate bucket and file-read budget
- the per-credential concurrency slot
- the `actor_id` recorded in the change journal
- attribution in diagnostics

The published limits say `per_credential`; the credential in question is the session.

This is why a single shared token is not merely inelegant but structurally
incapable of fairness: with no credential id, there is no unit to divide by, so
agents compete for one global limit and the loudest wins. See
[concurrency.md](concurrency.md).

**One session per agent, the lead included.** Sessions that a lead opens have their own limits, like any other, and
`opened_by` in the answer of `open_session` names the session that opened them.

**Idempotency keys belong to the role credential, not the session.** Otherwise an agent
that reconnects and retries a write would arrive as a new session and apply it twice.

## Attribution

Agents should identify themselves, but **not all identity is trustworthy, and the
API does not pretend otherwise.**

| Field | Source | Trust |
| --- | --- | --- |
| `actor_id` | The session credential's id, server-side | Trustworthy |
| `parent_id` | The role credential that opened the session, server-side | Trustworthy |
| `credential_label` | The credential | Trustworthy |
| `client_id` | Agent header `X-Client-Id` | Untrusted hint |
| `session_id` | Agent header `X-Session-Id`. **Not** the session credential, which is `actor_id` | Untrusted hint |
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
    "actor_id": "sess_91be",
    "parent_id": "cred_7f3a",
    "tier": "session",
    "client_id": "claude-code",
    "session_id": "01JQ8X…"
  },
  "path": "Projects/Roadmap.md",
  "result": "accepted",
  "code": null,
  "detail": {
    "change_id": "chg_7f3a",
    "operation": "append_to_section",
    "request_id": "req_a81c",
    "previous_revision": "sha256:abc",
    "new_revision": "sha256:def",
    "idempotency_key": "018f3c2a-…"
  }
}
```

`sequence` is monotonic, assigned under the caller's own synchronous block. A gap is normal
after a restart. `at` is epoch milliseconds supplied by the caller rather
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
  "credential_id": "sess_91be",
  "label": "research agent",
  "tier": "session",
  "scopes": ["vault:read", "metadata:read", "search:read", "links:read"],
  "expires_at": "2026-09-26T15:02:58.000Z"
}
```

A token this build does not recognise gets no `caller` block rather than a refusal, because
discovery must always answer. `authentication_required` says whether that matters. The same holds over MCP for a `session` that is
not live: no `caller`, and a warning that says how to open a new one. Without it the block would describe the role credential.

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
  "parameters": { "scopes": ["vault:update"] }
}
```

The message asks for a credential that holds them, in Obsidian settings → Multi-Agent MCP → Credentials.

The agent can then report precisely what is missing rather than a bare denial.

An in-app escalation prompt — a modal raised when an agent requests a wider
scope — is an open decision, not a commitment. It would be a pending-approval
state machine, and at the current scale a manual mint covers the case. See
[open-decisions.md](open-decisions.md).

## When credential management returns

Post-MVP, if automation genuinely needs it, the answer is **not** a bearer token
in the same store. A `credentials:write` scope is self-escalating by
construction, and an admin token reintroduces the exact defect the two-kind model
removed.

The viable anchors are a local transport trust anchor — a Unix socket or named
pipe that never crosses the network — or a single-use pairing code shown in the
UI that exchanges for a short-lived management token.

Programmatic credential management is a recorded rejected option for now; see
[open-decisions.md](open-decisions.md).
