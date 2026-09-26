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

## Transports

Both adapters are served by one listener, at `/v1` and `/mcp`, with independent
enable switches. See [transport.md](transport.md).

## Dependency capability detection

The core asks the `DependencyProbe` port. It never asks a third-party plugin
directly, and it never caches availability across a plugin change — availability
is re-read per request so enabling Smart Connections mid-session is reflected
without a reload.
