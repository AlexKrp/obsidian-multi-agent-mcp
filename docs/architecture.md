# Architecture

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
- **Authentication, authorization, and every swarm control**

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

- `core/` never imports from `adapters/`.
- `features/<f>/service.ts` never imports another feature. Cross-feature work
  goes through `core/`.
- Only `src/integrations/` touches `app.plugins.*` or `app.internalPlugins.*`.
  The core declares the `DependencyProbe` port; integrations implement it.
- The feature-gate check lives in the feature service, so both adapters inherit
  it rather than each re-implementing it.
- `src/toggles.ts`, `src/types.ts`, and everything under `src/core/` import
  nothing from `obsidian`, which is what makes them testable without a runtime.

## Source layout

```text
src/
  main.ts              plugin entry, lifecycle, settings, commands
  settings.ts          declarative settings tab
  toggles.ts           the feature toggle registry — imports nothing
  types.ts             error codes, ApiError, envelope types, settings
  core/
    envelope.ts        the shared success/error envelope
    dependencies.ts    the DependencyProbe port and DependencyStatus
    capabilities/      the capability report
    features/gate.ts   toggle enforcement
    vault/             read, write, revisions, path policy
    search/            text, metadata, semantic adapter
    context/           context assembly and budgets
    changes/           plan / apply / verify / undo
    audit/             the change journal
  features/            one directory per toggleable feature
  adapters/
    http/              routes, schemas, error mapping
    mcp/               tool definitions
  integrations/        typed adapters for third-party plugins
```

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
