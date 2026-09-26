# Product

## Recommended identity

- Product: **Agentic Obsidian API**
- Plugin display name: **Agentic Obsidian**
- Repository/package: `agentic-obsidian-api`
- Plugin ID: `agentic-obsidian-api`
- MCP server: `agentic-obsidian`
- API version: `v1`

Suggested description:

> An AI-first semantic vault API for Obsidian, with HTTP and MCP interfaces for search, retrieval, and safe vault changes.

The name must not imply official affiliation with Obsidian or the original Obsidian API project.

## Target users

Approximately 95% of usage is expected to come from AI agents rather than human-operated clients.

The product should optimize for:

- Reliable tool calls
- Low ambiguity
- Compact structured responses
- Safe autonomous writes
- Semantic retrieval
- Recoverable errors
- Deterministic behavior
- Auditability
- Multi-agent coordination

## Main workflow

```text
search → retrieve context → propose changes → inspect diff → apply → verify → undo if needed
```

## Design principles

1. Structured responses over human-oriented text
2. Explicit operations over ambiguous commands
3. Plan/apply writes
4. Revision-based conflict detection
5. Scoped permissions
6. Bounded results and context budgets
7. Provenance and auditability
8. Provider-independent retrieval
9. HTTP and MCP backed by one core implementation
10. Clear trust boundaries for vault content
