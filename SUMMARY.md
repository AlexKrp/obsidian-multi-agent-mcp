# Agentic Obsidian API

Discussion summary for the new AI-first Obsidian API and MCP project.

## Documentation index

- [Documentation index](docs/README.md)
- [Product](docs/product.md)
- [Architecture](docs/architecture.md)
- [Integrations](docs/integrations.md)
- [Semantic search](docs/search.md)
- [Context retrieval](docs/context-retrieval.md)
- [Agent tools](docs/agent-tools.md)
- [Write model](docs/write-model.md)
- [API contract](docs/api-contract.md)
- [Knowledge API needs](docs/knowledge-api-needs.md)
- [Security](docs/security.md)
- [Testing](docs/testing.md)
- [Tooling](docs/tooling.md)
- [Roadmap](docs/roadmap.md)
- [Compatibility](docs/compatibility.md)
- [Open decisions](docs/open-decisions.md)


## Current direction

The project is an AI-first semantic vault API for Obsidian. AI agents are the primary users. HTTP and MCP should share one core implementation.

Smart Connections is required for semantic search and context retrieval. Templater is required for template execution and agent-generated note workflows. Dependency and index state must be explicit.

Semantic search is the default and core feature. The API should never silently present lexical results as semantic results. Index freshness, provider information, limits, truncation, and fallback behavior must be visible to the agent.

Writes should use a plan/apply/verify/undo workflow with explicit operations, revisions, idempotency, and audit records. New independent development with behavioral references is preferred over copying the old implementation.
