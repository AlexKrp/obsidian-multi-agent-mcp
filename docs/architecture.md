# Architecture

## Shared core

HTTP and MCP are adapters over one internal application layer:

```text
Core vault services
        |
        +-- HTTP API adapter
        |
        +-- MCP adapter
        |
        +-- Future CLI/SDK adapters
```

The API and MCP must not contain separate search or vault logic. Both must call the same services.

## Core services

The core layer owns:

- Vault reads and writes
- Semantic search
- Context assembly
- Metadata and link operations
- Change planning
- Change application
- Undo and audit history
- Dependency capability detection
- Index freshness tracking

This architecture allows the same behavior and contract tests to be used for HTTP and MCP.

## Core capability flow

```text
HTTP /v1/search ─┐
                  ├──> SearchService ──> Smart Connections adapter
MCP search_vault ─┘
```

```text
HTTP /v1/context ─┐
                   ├──> ContextService ──> vault, metadata, links, search
MCP get_context ───┘
```

## Adapter responsibilities

### HTTP adapter

- Parse requests
- Validate HTTP inputs
- Authenticate requests
- Map errors to HTTP status codes
- Serialize the common response envelope
- Expose OpenAPI documentation

### MCP adapter

- Map semantic tools to core services
- Validate tool arguments
- Return structured tool results
- Report capability and dependency state
- Preserve pagination and truncation metadata

Neither adapter should own business rules.
