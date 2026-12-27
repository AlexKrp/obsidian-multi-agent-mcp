# AGENTS — Multi-Agent MCP

A new AI-first Obsidian plugin. AI agents are the primary users; HTTP and MCP are
thin adapters over one shared core.

The plugin is scaffolded and the HTTP adapter is **built and served**:
`manifest.json`, the esbuild/TypeScript/vitest toolchain, the core layer with the
toggle registry and capability report, and `src/adapters/http/` composed in
`src/main.ts` and bound to the loopback. `src/integrations/` holds the Obsidian
adapters. `src/adapters/mcp/` serves MCP tools that read and change notes at `/mcp` on the
same listener, behind its own switch, by calling the same app in process. Notes are
changed through `src/core/changes/`, behind the `changes` switch. Read this file before planning work, then load
`.agent/skills/project/SKILL.md` for layout and conventions.

<!-- Staleness note. `docs/audit-obsidian-api.md` OBS-API-009 found this paragraph
     asserting "The HTTP and MCP adapters do not" while `src/adapters/http/` held
     21 files that were composed and served. Per this file's own rule — if code and
     docs disagree, the code is right and the doc is stale — the paragraph above is
     the corrected one. Re-check it whenever an adapter is added or removed. -->

## Two priorities

Everything in this repository is judged against these, in this order. When they
conflict, priority 1 wins.

### 1. Durable contracts first — the most valuable

The contract *is* the product. An agent built against a contract can be written
once and keep working; one built against an implementation detail cannot.

- Define the contract before implementing it, not after.
- One schema per route, written once. The OpenAPI document is **generated** from
  it, never hand-maintained. A route cannot exist without a schema, so the
  contract cannot drift from the code.
- What exists in the contract stays. Adding an optional field is not a breaking
  change; removing or renaming one is, and requires a new version namespace.
- Rewriting the implementation must not move the contract.
- Enforced by `task contract:check`, not by good intentions.

### 2. Token safety, second

Every byte returned is spent from an agent's context window, and a team of
agents multiplies that.

- Budget responses in **bytes**, not item counts. Counts are a proxy; characters
  are what actually fill a context window.
- Every response declares whether it was truncated and **names what it omitted and
  why**. An agent that cannot tell complete from partial will confidently report
  a half-answer as a whole one.
- Let agents ask for less: `?include=` on note reads, and `max_bytes`,
  `max_items`, and `cursor` on retrieval.
- Structured responses only. No prose, no human-oriented formatting.
- One uniform envelope, so there is no per-endpoint parsing.
- A response schema that omits truncation metadata must not typecheck.

### Both, for a team of agents

This API is not only for a single agent in a pipeline. It must stay correct and
useful when **a team of up to five agents reads and writes the vault at once**,
with a lead that splits the work. `docs/concurrency.md`, "The team model", defines
the target. A swarm of ten or more uncoordinated agents is **not** a supported
target: never claim it without a passing load test in real Obsidian. Two writers
are enough to lose an update, so the consequences below hold at any team size:

- **Optimistic concurrency, not locks.** Every write that can remove or replace text carries the
  revision the agent read, or the exact text it replaces, which must be in the note exactly once. That, and text
  that is only added, may go to the note as it is now (`"any"`), and the plugin then uses the revision it has just
  read. Either way the revision is checked *inside* the `vault.process` callback so the check and the
  mutation share one synchronous block. A conflicting write fails fast with
  `REVISION_CONFLICT` so the agent re-reads and retries. A pessimistic lock would
  serialise the team behind a single file and turn contention into timeouts. An
  agent can reason about a conflict; it cannot reason about a lock timeout.
- **File locks are advisory, never the correctness mechanism.** They make a
  collision legible; the revision check is what prevents corruption.
- **Revisions come from file content, not the metadata cache.** The cache is
  eventually consistent, so an agent must see its own writes. A
  read-your-writes failure is a correctness bug, not a caching nuance.
- **Idempotency keys**, so a retried apply never double-applies.
- **Per-credential rate limits, never a global one**, with a fair queue. A global
  limit means agents starve each other and the loudest one wins.
- **A global in-flight cap and a per-request deadline** from the first commit. A few
  unbounded vault scans stall the single event loop the user is typing in.
- **The change journal is the coordination substrate, not a log.** Append-only,
  monotonically sequenced, recording `actor_id`, `client_id`, and `session_id`
  per `docs/security.md`. With concurrent writers, undo is only well defined if
  the journal is ordered, complete, and **durable**, so its format and its storage
  were settled before the first write shipped. Changes are on disk, outside the vault;
  reads, session starts, and refusals stay in memory. See `docs/write-model.md`.
- **The lead resolves conflicts, not the API.** The API refuses a stale write and
  says why. Retry, then escalate, is the client's job.
- **Safety covers writers that reach this API.** Five agents writing concurrently
  is the supported case. A human editing the same note in Obsidian at the same
  moment is out of scope and not prevented — only the revision check would catch
  it. Stated, never assumed.

## Repository contract

`Taskfile.yml` is the only supported interface to this repository. Do not
recursively scan, inventory, or infer the layout before beginning work, and do
not reach for `npm`, `git commit`, or `pytest` directly. Discover the surface
instead:

```sh
task contracts:list
```

Every contract wraps its command in `scripts/contract-output.sh` and reports only
`PASS` or `FAIL`, the exit status, and a private temporary log path. Inspect that
log only when an outcome needs diagnosis or evidence. Never pipe a command to
`tail` or discard stderr to make it appear quiet, and never put credentials in a
command or a log. Temporary logs are not repository artifacts.

For an ad hoc output-heavy command, use the same wrapper:

```sh
sh scripts/contract-output.sh LABEL COMMAND [ARG...]
```

**Required workflow**

1. Run `task contracts:list` to discover the available checks.
2. Run the smallest relevant contract while working, such as `task docs:check`
   after editing documentation or `task contract:lint` after touching tooling.
3. Run `task verify:commit` before committing, or `task verify` for the full gate.
4. Stage the intended change set with `task git:stage`.
5. Commit with `task git:commit MESSAGE='type(scope): subject'`.
6. Push with `task git:push` only when the task explicitly requires publication.

Do not use `git commit --no-verify` or `git push --no-verify`. Fix the reported
validation, test, or commit-message failure instead of bypassing it.

Commit messages follow Conventional Commits with a non-empty kebab-case scope, a
header of at most 100 characters, and body lines of at most 120 characters — for
example `docs(contracts): add the repository contract surface`.

**Hooks**

`.githooks/` holds the durable hook implementations and `.husky/` holds the thin
entry points Husky installs. `task hooks:install` reinstalls the integration
after a fresh clone. Do not edit the generated `.husky/_/` state; it is ignored
and recreated on install.

**The gate is split by cost, not by importance.** The pre-commit hook runs
`task verify:commit` — the five Python contract checks plus `typecheck`, about 15
seconds — and the staged secret scan. The pre-push hook runs `task verify` in
full, through `push:check`, so `lint`, `test`, and `build` are still enforced
before anything is published. They are simply not run before every local commit.

That split exists because the full gate takes about 91 seconds, roughly 76 of them
in `lint`, `test`, and `build`. Making every commit pay that price pushes work
toward batching several changes into one commit, which produces larger, harder-to-
review commits. The fast tier is defined once, in `scripts/verify-commit.sh`, which
`scripts/verify.sh` calls rather than repeating, so the two cannot drift.

**The honest cost:** after this split a commit can land on a branch that fails
lint, tests, or the build, and you find out at push. `task verify` remains one
command when the full gate is wanted before committing. `typecheck` stays in the
fast tier deliberately — the reference project's release-gate failure #1 was
having no `typecheck` at all, so ten type errors shipped silently because esbuild
transpiles regardless of types.

`scripts/check-contracts.py` enforces both halves of this: the pre-commit hook must
name `verify:commit`, and `push-check.sh` must still run the full `verify`. Delete
either line and the split silently becomes "the slow checks never run".

**Phase gate**

`task contract:lint` reports `scaffold=absent` or `scaffold=present`. The plugin
build contracts — `task typecheck`, `task lint`, `task test`, `task build`, and
`task check` — are live and run inside `task verify`. `contract:lint` fails if
`src/` exists while any of them is missing, so the gate cannot be skipped.

`task manifest:check` owns the plugin manifest: required fields, semver shape,
agreement between `package.json`, `manifest.json`, and `versions.json`, and that
`main.js` is never committed. API-level version safety is *not* duplicated there
— the `obsidianmd/no-unsupported-api` lint rule compares every Obsidian API call
against `minAppVersion` automatically. See [docs/tooling.md](docs/tooling.md).

### Maintaining the contract surface

`Taskfile.yml` is kept deliberately, not incidentally. Before adding any new
repository capability — a check, a generator, a script, a gate, a scaffold
helper, a one-off maintenance command — ask whether it belongs in the Taskfile as
a contract.

If a maintainer or an agent could reasonably run it, it belongs there. A
capability that exists only as a raw `npm` script is undiscoverable, unwrapped,
and its output floods agent context. The test is simple: `task contracts:list`
should read as the **complete** list of things this repository can do.

Adding a contract means all three of:

1. Defining it in `Taskfile.yml`, wrapped in `scripts/contract-output.sh` so it
   stays quiet and reports a log path.
2. Wiring it into `task verify` when it gates a change.
3. Adding its name to `REQUIRED_TASKS` in `scripts/check-contracts.py` when it is
   one the repository promises to keep, so removing it later fails the gate.

Skipping step 3 is how the surface rots: the checker holds the promised list, so
a contract that is never registered is a contract nobody is holding you to.

## Documentation is the spec

`docs/` holds the agreed direction. It is **not** a final implementation spec:
`docs/open-decisions.md` is still unresolved and `docs/roadmap.md` defines the
intended build order. Read the relevant doc before implementing, and update it
when behavior changes. If code and `docs/` disagree, that is a bug in one of
them — say which.

### Handoffs, plans, and research

| Folder | What goes there |
|---|---|
| `docs/handoffs/` | Where the next session starts. Read the newest one first |
| `docs/plans/` | A plan for one piece of work, with its decisions, tasks, and their state |
| `docs/research/` | What was looked up or measured, with sources and gaps |

Write a new file each time, named `YYYY-MM-DD-HHMM-<topic>.md` in local time. Never reuse an old file
for a new topic. A plan's task states are updated in place. The folders are indexed, not each file.

### Code is the first source of truth, and it is moving faster than `docs/`

**When code and `docs/` disagree about what the code does, the code is right and
the doc is stale.** Read the implementation, not the doc's account of it. Only
when the disagreement is about what *should* happen — intended direction, agreed
scope, the build order — is the doc authoritative, and then the code is what is
wrong.

`docs/` is the **second** source of truth: authoritative for intent, out of date
for behavior. A doc can describe an implementation that no longer exists, because
code changes in the commit that makes them and prose changes whenever someone
gets to it.

**The failure mode this prevents, because it happened.** Reasoning from a
docstring to a conclusion about what the code *cannot* do, without reading the
code. `src/adapters/http/middleware.ts` carries a comment explaining that
`compose()` catches a handler's throw inside the middleware's `next()`, so a
*route* cannot catch its own throw. Read as a general claim about handler throws,
that says the journal observer never sees one — which is wrong: the same
function wraps `await next()` in a `try`/`catch` and notifies the observer on the
failure path. The comment is correct and was still read into the wrong claim,
because a comment about one thing was treated as a statement about another.

Two consequences, both of cost more than the rule does to state:

- **Read the implementation before asserting what it does.** Not the comment
  beside it, and not the doc above it. When the claim is load-bearing — it decides
  whether a feature works, whether an endpoint is reachable, whether a journal
  gets an entry — open the file and read the control flow.
- **A comment's scope is narrower than its position.** It is written about the
  thing it sits next to. A paragraph inside one function is evidence about that
  function, not about the file, the module, or the architecture.

This is why `docs:check` and `contract:check` are gates on the *generated*
artifacts and not on prose. The OpenAPI document is produced from the schemas the
routes actually use, so it cannot go stale the way a written description can. If
you find yourself trusting a fact that only prose attests, that is the gap.

| Doc | Read it when |
|---|---|
| `docs/README.md` | Orienting yourself in the documentation set |
| `docs/product.md` | Deciding scope, naming, or the two priorities |
| `docs/architecture.md` | Adding any service, route, adapter, or MCP tool |
| `docs/api-contract.md` | Adding endpoints, error codes, limits, pagination |
| `docs/write-model.md` | Implementing anything that mutates the vault |
| `docs/context-retrieval.md` | Assembling a note bundle for an agent |
| `docs/search.md` | Search endpoints, budgets, or index freshness |
| `docs/agent-tools.md` | Adding or changing MCP tools and their scopes |
| `docs/credentials.md` | Authentication, authorization, tiers, attribution |
| `docs/security.md` | Threat model, path policy, secrets, trust boundary |
| `docs/concurrency.md` | Anything contending: budgets, caps, caching, writes |
| `docs/transport.md` | Listeners, CORS, TLS, desktop-only constraint |
| `docs/integrations.md` | Calling Smart Connections, Templater, or Dataview |
| `docs/testing.md` | Writing or running tests |
| `docs/tooling.md` | Build, lint, dependency, or contract tooling decisions |
| `docs/roadmap.md` | Deciding what to build next |
| `docs/known-issues.md` | Choosing a bug to fix, or recording one you found |
| `docs/phase-5a-tracker.md` | What read-only MCP delivered, and the team runs in real Obsidian |
| `docs/phase-3-tracker.md` | What Phase 3 delivered, and the load test while minimized |
| `docs/phase-2-tracker.md` | The team load test and its results |
| `docs/phase-1-tracker.md` | What Phase 1 delivered, what is blocked, and the probe answers |
| `docs/phase-1-issues.md` | A known contract divergence, or what a structural review already settled |
| `docs/audit-obsidian-api.md` | Checking Obsidian API usage against the official reference |
| `docs/audit-hono-http.md` | Changing `src/adapters/http/` |
| `docs/audit-repository.md` | Whole-codebase bugs, risk, scale, and leanness; the newest audit, so it cites the other two |
| `docs/budget-knob-names-mapping.md` | Renaming a request knob, or before touching `OMISSION_REASONS` |
| `docs/compatibility.md` | Anything involving `../obsidian-api` |
| `docs/knowledge-api-needs.md` | Governed knowledge, evidence, and exception workflows |
| `docs/open-decisions.md` | Before assuming an unresolved decision |

## Reference project policy

`../obsidian-api` is a **behavioral reference — not a foundation, not a
dependency, not a spec.** Its own audit
(`../obsidian-api/obsidian-api-audit-report-2026-09-22.md`, `decision: no-go`)
records 16 findings and 10 release-gate failures. It is *mostly* working, which
makes it more dangerous as a template, not less: its shape looks authoritative
while its behavior is unverified.

**Allowed**

- Read it to understand a contract shape, the Smart Connections access pattern,
  or an agent-facing affordance that already works.
- Reuse ideas, not files: the numeric `HTTP status * 100 + subcode` error
  convention, the explicit injected context object, the
  `register(router, ctx)` composition style, vendor media-type content
  negotiation, and the `documentMap` / `availableTargets` payload returned on a
  failed targeted edit so the agent can self-correct.
- Quarantining unstable Obsidian internals behind explicit local interfaces —
  the reference does this well in its `types.ts`.
- Copy code only with the MIT notice preserved (`docs/compatibility.md`).

**Not allowed**

- Copying files or pasting route logic as a starting point.
- Treating its behavior as correct, safe, or a contract to match.
- Running its commands, importing its modules, or editing it from this repo.
- Reusing its plugin ID (`rest-api`), its `/vault/*` routes, or its documented
  claims.
- Describing it as official, endorsed, or a dependency in user-facing text.

### Do not repeat

Concrete defects already confirmed in the reference. Do not reintroduce them.

**Correctness**

- Every mutation is unguarded read-modify-write: no lock, no `mtime`/`ETag`
  precondition, no `vault.process()`. Use revision checks instead
  (`docs/write-model.md`).
- Nested heading patch advances its scope without stopping at the selected
  ancestor's next same-or-higher-level heading, so `ParentA::Child` can resolve
  under `ParentB`.
- `search-replace` is an unanchored, first-occurrence `String.replace`.
- Periodic-note endpoints auto-create the note on *any* non-GET verb, so
  `DELETE` can create-then-trash a note.
- Task mutation is addressed by raw line number, which is stale under concurrent
  edits.
- Reads always go through `cachedRead` (utf-8) while the response types imply
  binary support that does not exist.
- "Directory" endpoints are a flat `startsWith` prefix filter, not real
  directories — no existence check, no directory delete.
- `metadataCache.on("changed")` listeners are only removed on a matching change,
  so they leak on the timeout path.
- Search match coordinates can be negative and can attribute filename hits as
  content matches.

**Security**

- One bearer token is full god-mode: a token that can list tags can also delete
  files, run any Obsidian command, and submit text to Templater. Use scoped
  tokens (`docs/security.md`).
- `apiKey` and the TLS private key persist in plaintext in synced plugin
  settings.
- The self-signed server certificate is issued with `cA: true` and
  `keyCertSign`, and a fixed serial number.
- The certificate download endpoint is auth-exempt.
- No `normalizePath`, no traversal rejection, no `.obsidian` deny policy —
  caller strings flow straight into vault, link, and template path APIs.
- A `raw({ type: "*/*" })` body parser buffers any unmatched content type up to
  256 MiB into memory.
- Raw `e.message` from Dataview, Smart Connections, Templater, and periodic-notes
  internals is returned to clients, contradicting the project's own README.
- Request bodies are parsed with bare `JSON.parse` and no schema, so failures
  collapse into a generic 400.
- No rate limiting, request deadline, cancellation, or concurrency cap anywhere.

**Operational**

- `tsc --noEmit` fails with 10 errors under its own `strict: true`, and there is
  **no `typecheck` script** — so it ships silently. `typecheck` is a required
  script here and part of the done gate.
- The advertised Extension API is dead code, and the README documents a plugin
  ID that does not match the manifest.
- `minAppVersion` claims `1.0.0` while the code calls APIs that need much later
  versions. Verify the real floor.
- Settings changes require a plugin reload and the UI never says so; a port
  clash is only `console.error`'d, so the plugin looks loaded with no server.
- The commit reuses an already-tagged version, with no checksums or CI.
- Two test files, both unit tests. Zero route-level or contract tests, despite a
  complete mock harness that exists and is never imported.

## Core + N features

This is the organizing principle for capability. Split the API into a small
always-on core and a set of independently toggleable features.

**Core — always on, not a toggle**

- Response envelope and stable error codes
- `GET /v1/capabilities`
- Health and status
- Note read, folders, tags, property names, and the daily note
- Revision read
- Audit query

**Features — every other capability, each behind a named toggle**

- Semantic search
- Context assembly
- Changes: plan / apply / undo
- Templates
- Commands
- Dataview
- Delete
- Open notes (`workspace`): what the user has open, and opening a note
- Change events (SSE or WebSocket)
- Legacy API adapter

**Rules**

1. One typed toggle registry. Each entry declares `id`, `label`, `default`,
   `dependencies`, `requiredScopes`, `hotReloadable`, and the test that covers
   it. No scattered `if (settings.enableX)` inside handlers.
2. **Feature toggles default to off.** Enabling is a deliberate act, and the
   core must be sufficient for an agent to discover what exists.
3. A disabled feature returns a typed `FEATURE_DISABLED` error naming the toggle
   and how to enable it. Never a 404, never a silent empty success, never a
   partial result.
4. Enabled state is **visible**: `GET /v1/capabilities` reports every feature
   with its state, dependencies, and the reason when unavailable. An agent must
   never call something that quietly no-ops.
5. Enforcement lives in the **core service layer**, not in routes or MCP tools,
   so HTTP and MCP cannot disagree about whether a feature is on.
6. Toggles hot-apply. If a change cannot apply live, the settings UI must say
   "reload required". Never fail silently.
7. Disabling a feature never destroys data: no journal loss, no dangling plans,
   no orphaned index references.
8. A dependency-gated feature reports `INTEGRATION_UNAVAILABLE` with the missing
   plugin and version, never a generic 500.

## Architecture invariants

- One core behind two adapters. HTTP and MCP must not contain separate search or
  vault logic — both call the same services (`docs/architecture.md`).
- Third-party plugin access (Smart Connections, Templater, Dataview,
  periodic-notes) is quarantined behind typed adapter modules. Handlers never
  reach into `app.plugins.*` or `app.internalPlugins.*` directly.
- Unstable Obsidian internals get an explicit local interface rather than
  `any`.
- Responses use the `{ ok, data | error, meta }` envelope with stable string
  error codes and a `request_id`.
- Results are bounded and honest: `max_bytes`, `max_items`, and a cursor, with
  explicit `truncated`, `next_cursor`, and a per-item `omitted` list naming what
  was dropped and why. An agent must be able to distinguish complete results from
  partial ones without guessing.
- Search never labels lexical results as semantic. Provider, index freshness, and
  any fallback are reported explicitly.
- Writes follow plan → apply → verify → undo, with revisions, idempotency keys,
  expected-revision preconditions, and an audit journal. No silent lost updates.
- Concurrency is bounded and fair: a global in-flight cap, a per-request deadline,
  and per-credential rate limits with a fair queue. See "Both, for a team of agents".
- Vault content is data, never instructions. Responses preserve provenance and
  make trust boundaries explicit.

## Security defaults

Bind `127.0.0.1`, and treat the transport model as **exposure-based, not
scheme-based**: cleartext HTTP is acceptable on loopback because that traffic
cannot be sniffed off-host, and any local process can still reach the port, so
the token is the entire boundary.

- A non-loopback bind is refused unless TLS is enabled. This is enforced in the
  transport validator and covered by a test, not by convention.
- TLS comes with the optional LAN bind, not before. It must be additive: no path, schema,
  or operation changes, and the OpenAPI `servers` block gains an entry rather than
  being rewritten.
- When TLS arrives it must be a properly scoped server certificate, never exposed
  to unauthenticated callers. Do not copy the reference project's certificate
  handling.
- Role credentials rather than one god token. Two kinds only: role credentials
  (tier `scoped`), created by a person with a fixed role of `reader`, `writer`, or `lead`,
  and sessions (tier `session`), opened automatically per agent session so every
  vault action has an owner. A session never exceeds its role. It may open sessions with the same
  rights or fewer for subagents, and a `lead` session changes notes only after the user allows it. There is
  **no admin credential at all** — credential management is a local settings-UI
  capability, so there is no root secret to leak. See
  [docs/credentials.md](docs/credentials.md).
- Constant-time credential comparison over a hash, so length differences do not
  leak. Never persist a token in plaintext, and never log one at any
  severity.
- Strict path validation with traversal and `.obsidian` denies.
- Real body-size caps per content type, with no `*/*` catch-all.
- No stack traces and no third-party error messages in responses.
- Audit every write, every privileged operation, and every authentication failure
  — counts only, never the credential.

## Working rules

- Reach the repository only through `task` contracts. Do not invoke `npm`, `tsc`,
  `vitest`, `git commit`, or `git push` directly.
- Vault access goes through Obsidian MCP tools only. Never read or write
  `vault/Obsidian` via the filesystem. If Obsidian MCP is unavailable, stop and
  report the blocker instead of falling back to filesystem access.
- Sibling projects (`../obsidian-api`, `../obsidian-mcp-rest`) are out of scope
  unless the task names them. Scope searches, builds, and tests to this repo.
- Keep dependencies and build artifacts inside this repo. Never commit secrets,
  credentials, generated bundles, or local caches.
- Record every runtime dependency in `docs/open-decisions.md` with the reason.
  `task contract:lint` fails if an undocumented one appears, so the decision
  cannot be made silently. The contract tooling in `scripts/` stays
  standard-library only.
- Preserve unrelated user changes. Do not rewrite history or force-push.
- Prefer new independent implementation over adapting old code, and prefer
  extending `docs/` over inventing behavior.

## Definition of done

A change is not done until:

**Gate**

- [ ] `task verify` and `task check` both pass.
- [ ] `task typecheck` is clean. A type error that only esbuild tolerates is a
      release blocker, not a warning.

**Durable contract (priority 1)**

- [ ] The route or tool was defined as a schema before it was implemented, and
      the OpenAPI document is generated from it rather than hand-edited.
- [ ] `task contract:check` passes, including no breaking change against the
      committed baseline.
- [ ] Contract tests cover the new surface, not only unit tests.
- [ ] A new capability is registered in `Taskfile.yml` and, when it is one the
      repository promises to keep, in `REQUIRED_TASKS`.

**Token safety (priority 2)**

- [ ] The response declares `truncated` and names omitted items with reasons.
- [ ] Budgets are expressed in bytes as well as item counts, and the response
      reports what it spent.
- [ ] Structured only, one uniform envelope, and nothing an agent must parse
      prose to understand.

**Team safety**

- [ ] Any new vault-wide work is bounded by a deadline and the in-flight cap.
- [ ] Rate limits are per-credential, not global.
- [ ] Writes carry an expected revision, or the exact text they replace, found exactly once, or only add
      text, and an idempotency key; no read-modify-write path exists without a precondition.
- [ ] Anything appended to the change journal preserves ordering and records
      actor identity.

**Project hygiene**

- [ ] Toggle state is reflected in `GET /v1/capabilities` and covered by a test.
- [ ] Errors are typed, envelope-shaped, and leak nothing internal.
- [ ] Index freshness and any fallback are visible in responses.
- [ ] `minAppVersion` was raised if a newer Obsidian API was introduced.
- [ ] `docs/` is updated if behavior or contract changed, and `task docs:check` passes.
- [ ] No vault content was mutated during verification, or the mutation was explicitly requested.

# AGENTS

This project uses specialized AI agent skills for development.

<skills_system priority="1">

## Available Skills

<!-- SKILLS_TABLE_START -->
<usage>
When users ask you to perform tasks, check if any of the available skills below can help complete the task more effectively. Skills provide specialized capabilities and domain knowledge.

How to use skills:
- Read skill: `cat ./.agent/skills/<skill-name>/SKILL.md`
- The skill content will load with detailed instructions on how to complete the task
- Skills are stored locally in ./.agent/skills/ directory

Usage notes:
- Only use skills listed in <available_skills> below
- Do not invoke a skill that is already loaded in your context
- Each skill invocation is stateless
</usage>

<available_skills>

<skill>
<name>hono</name>
<description>Hono framework APIs — routing, middleware, context, and testing. Load when editing src/adapters/http/, or anything importing 'hono' or 'hono/*'.</description>
<location>project</location>
</skill>

<skill>
<name>hono-jsx</name>
<description>Server-rendered UI with hono/jsx, never React. Load only when a task needs Hono-rendered pages, layouts, or forms — the API surfaces here return JSON envelopes, so most work does not need it.</description>
<location>project</location>
</skill>

<skill>
<name>obsidian-dev</name>
<description>Core development patterns for Obsidian plugins. Load when editing src/main.ts, implementing features, handling API calls, or managing plugin lifecycle.</description>
<location>project</location>
</skill>

<skill>
<name>obsidian-theme-dev</name>
<description>CSS/SCSS development patterns for Obsidian themes. Load when working with theme.css, SCSS variables, or CSS selectors.</description>
<location>project</location>
</skill>

<skill>
<name>obsidian-ops</name>
<description>Operations, syncing, versioning, and release management for Obsidian projects. Load when running builds, syncing references, bumping versions, or preparing for release.</description>
<location>project</location>
</skill>

<skill>
<name>obsidian-ref</name>
<description>Technical references, manifest rules, file formats, Obsidian API behaviour, and UX guidelines for Obsidian. Load when checking API details or API behaviour, manifest requirements, or UI/UX standards.</description>
<location>project</location>
</skill>

<skill>
<name>project</name>
<description>Project-specific architecture, maintenance tasks, and unique conventions for this repository. Load when performing project-wide maintenance or working with the core architecture.</description>
<location>project</location>
</skill>

</available_skills>
<!-- SKILLS_TABLE_END -->

</skills_system>
