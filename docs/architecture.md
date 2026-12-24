# Architecture

## Target: a team, not a swarm

The API serves one user's team of **up to five agents, one of them the lead**. The
lead is a role in the client, not in the API:

```text
        lead (splits the work, settles conflicts)
          |            |            |
       agent A      agent B      agent C       one session each
          |            |            |
          +------------+------------+
                       |
              HTTP /v1  or  MCP /mcp
                       |
   core: identity -> limits -> revision check -> journal
                       |
                 Obsidian vault
```

| Concern | Owner |
| --- | --- |
| Splitting work so agents rarely share a note | Lead |
| Settling a conflict that retries did not | Lead |
| Refusing a stale write, and never losing an update | API |
| Saying who changed what, across restarts | API |
| Keeping the editor responsive | API |

The API must stay correct even when the lead splits work badly. Coordination makes
conflicts rare; the revision check makes them safe. Numbers, the conflict rule, and
what would reopen the swarm question are in
[concurrency.md](concurrency.md#the-team-model).

### What is not built yet

The target above is the design. In the code today:

- Every caller is the one `anonymous` identity, so a team shares a single budget and
  the journal cannot tell its members apart. Credentials are Phase 3.
- The journal is held in memory and is recreated with the listener, so a restart
  erases it. Durable storage is a Phase 4 prerequisite.
- There is no write route.

## One core, two adapters

HTTP and MCP are adapters over one internal application layer:

```text
                        Core services
        (vault, search, context, changes, auth, limits, journal)
                                |
                +---------------+---------------+
                |               |               |
          HTTP adapter    MCP adapter     Future CLI/SDK
                |               |               |
          /v1/*             /mcp
```

Neither adapter contains search or vault logic. Both call the same services, so
the same behaviour and the same contract tests cover both.

**One plugin, not two.** A separate MCP plugin would be an HTTP client of the REST
plugin, so the two would version independently and drift — the MCP side calling
endpoints that moved or never existed in the installed version. Shipping both
adapters in one plugin makes that skew structurally impossible, and gives one
settings tab, one credential store, and one journal. The reference project used
the two-plugin shape, which is why it needed to reason about a legacy
compatibility adapter at all.

## Core services

The core layer owns:

- Vault reads and writes
- Semantic, lexical, and metadata search
- Context assembly
- Metadata and link operations
- Change planning, application, and undo
- Audit journal
- **Authentication, authorization, and every concurrency control**

That last one is deliberate. Rate limiting, read budgets, the in-flight cap, and
journal attribution all key on `credential_id` and live in core. If they lived in
an adapter, a client could escape its budget by switching transports, and the cap
would be fiction.

## Core capability flow

```text
HTTP /v1/search/text  ─┐
MCP  search_vault     ─┼──> SearchService ──> core lexical / metadata
                       ┘                      └─> Smart Connections adapter
                                                   (only when the toggle is on)

HTTP POST /v1/context ─┐
MCP  get_note_context ─┴──> ContextService ──> vault, metadata, links
```

## Layering invariants

These are enforced by `task architecture:spec:check`, not promised here. This
section states *what* they are and *why*; the gate is what makes them true.

- `core/` never imports from `adapters/`, `integrations/`, `contract/`, or
  `features/`. Cross-feature work goes through `core/`.
- `features/<f>/service.ts` never imports another feature.
- Only `src/integrations/` and the plugin edge — `main.ts`, `settings.ts` —
  import `obsidian`. The core declares ports; integrations implement them.
- `src/toggles.ts`, `src/types.ts`, and everything under `src/core/` import
  nothing from `obsidian`, which is what makes them testable without a runtime.
- A route imports no other route, except three named siblings that have not yet
  been moved to the layer that owns them. See the note below.

### The route-to-route rule, and why it has exceptions

A route importing another route means the directory is organised by *step in the
request lifecycle* rather than by responsibility — a flowchart decomposition,
which is the shape that produces modules nobody can place. So the gate forbids it.

Three siblings are exempt, and the exemption list is deliberately a to-do list
rather than a convenience: `mount.ts` is the registration seam, and
`note-read.ts` and `search-runtime.ts` are shared vocabulary that have not yet
been moved to the layer that owns them. Each is a failure waiting to be resolved
by a vertical move — the inbound link walk to `core/search/`, an admission seam to
a core port — rather than something a reader has to infer from the import graph.
Removing an entry from the list is a deliberate edit to
`scripts/check-boundaries.py`.

It was four. The fourth was `search-read.ts`, which held `max_bytes` and
`max_items` — priority 2 of `AGENTS.md`, owned on its request side by a search
route, which is why `context.ts` had to import budget fields from a module named
after an unrelated endpoint. Both fields have since been renamed
(`max_response_bytes`, `max_results`) and the third knob split out as
`max_inbound_rows`; the reasoning is in
[phase-1-issues.md](phase-1-issues.md) F12. Those fields and the two response
schemas now sit in `adapters/http/budget.ts`, and what remained is
`adapters/http/search-schema.ts`:
search vocabulary at the adapter level, so no route reaches sideways into
`routes/` to get it. See [phase-1-issues.md](phase-1-issues.md), F2 and F3.

The rule is intentionally narrow. It does **not** forbid a route from importing
`middleware.ts` or `types.ts`: those are the same layer or legitimate shared
vocabulary, and no architectural invariant stands behind forbidding them.

## Source layout

**The layout is generated, not written here.** `architecture/structure.json`
holds the module inventory, the resolved import graph, the per-file code size, and
the declared cycles, and `task architecture:spec:check` regenerates it and
compares bytes.

That is deliberate, and it is the correction of a real failure. This section
previously carried a hand-maintained tree that had gone stale while every path
cited anywhere in `docs/` still resolved: it listed `core/audit/`,
`core/changes/`, `features/`, and `adapters/mcp/`, none of which exist, and
omitted `contract/`, `core/auth/`, `core/features/`, and `adapters/http/routes/`,
all of which do. The reason a schematic rots while citations do not is that a
document citing `src/core/vault/paths.ts` breaks when the file is renamed, so
somebody notices — whereas a tree of *planned* directories can never break,
because planned directories do not exist to break. **Staleness lives exactly where
there is no mechanical check**, so the fix is to take the structure out of prose.

Read `architecture/structure.json` for what exists, and the module docstrings in
`src/` for why. Fifty-four percent of `src/` is comment and that density is an
asset, not bloat: it is why `paths.ts` records why it reimplements `normalizePath`
and why `core/runtime.ts` explains why the revision counter starts at 1. Those
comments are the most current documentation in the repository, because they are
written next to the code they describe.

## Adapter responsibilities

### HTTP adapter

- Define routes as schemas, which are the single source of the contract
- Validate inputs at runtime
- Map errors to the shared envelope
- Serve the generated OpenAPI document

### MCP adapter

- Map semantic tools to the same core services
- Validate tool arguments against the same schemas
- Return the same structures and the same error code strings in MCP's own shape
- Report capability and dependency state

Neither adapter owns a business rule, and neither may quietly diverge from the
other.

## Contract generation

Routes and tools are defined once, as schemas. The OpenAPI document is
**generated** from them, never hand-maintained. A route cannot exist without a
schema, so the contract cannot drift from the code.

`task contract:check` verifies the generated document matches the checked-in
copy, that every route has a schema, and that no committed contract has been
broken since `HEAD`.

## Scope: substrate, not governance

The API is a **general substrate**: content, revisions, bounded search, context
assembly, and safe writes with a journal. It is deliberately **not** a
governance engine.

A vault-local system may already provide validators, a relationship graph, stable
id allocation, evidence records, and publication gates. That system is a
**consumer** of this API, not part of it, and the API holds **no governance
schema at all** — no stable knowledge ids, no evidence tables, no publication
state.

Two reasons this is the right split:

- **Duplicating those rules in the plugin would create a second implementation
  that drifts** from the first, which is exactly the failure the knowledge
  document warns against with *"must not maintain a second hand-written parameter
  list."*
- **The rules are domain logic, not substrate.** They change when the governance
  model changes. The substrate changes when Obsidian's API changes. Coupling them
  couples two different release cadences.

### The `prepare` seam

The one integration point worth designing deliberately. Governance logic should
be invocable **without a third-party plugin in the middle**:

```text
governance layer  →  pure: validate, resolve, preflight, propose a path
                       allocates nothing permanent, writes nothing
        ↓  prepared payload
API               →  applies under a precondition, with an idempotency key
                       and a journal entry
```

Why it matters: writes are the only place revisions, idempotency, and the journal
are load-bearing. If content reaches the vault through a third-party plugin, the
audit trail has a hole exactly where it claims to be strongest — and for a
knowledge base whose value is evidence of what was published and when, that hole
is the product.

So the API exposes a `prepare`-shaped contract. A rules layer already written as a
pure function — validate, resolve, preflight, return the proposed payload —
satisfies most of it, and the reusable artifact is the **interface**, not the
implementation. That is what makes a personal ruleset generally usable.

A `prepare` result is rejected with `PREPARATION_EXPIRED` if the underlying file
moves in between.

### Retrieval index

A rebuildable cache inside the plugin, using only public Obsidian APIs.

The decisive point is that **owning the index requires zero Obsidian internals**,
whereas depending on a third-party search plugin's private
`env.smart_sources.lookup(...)` is exactly the fragility the layering rules exist
to prevent. Building our own is therefore architecturally *cleaner* than the
alternative, not a compromise.

The database is **never** a source of truth. Obsidian will not write to it, and
sync changes files behind Obsidian's back, so a watcher cannot be trusted to
invalidate it. Every read validates against `mtime + size + hash` and reindexes on
mismatch, with staleness reported in the response. Whole-revision invalidation is
the simplest correct version; per-path is finer and not yet worth it.

The build itself is the user-visible risk: background, incremental, cancellable,
resumable, observable. A vault that freezes on first run is the worst outcome
available.

## Transports

Both adapters are served by one listener, at `/v1` and `/mcp`, with independent
enable switches. See [transport.md](transport.md).

## Dependency capability detection

The core asks the `DependencyProbe` port. It never asks a third-party plugin
directly, and it never caches availability across a plugin change — availability
is re-read per request so enabling Smart Connections mid-session is reflected
without a reload.
