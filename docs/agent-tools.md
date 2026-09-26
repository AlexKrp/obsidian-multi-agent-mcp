# Agent tools

The raw HTTP API may be broad, but the MCP surface should expose a small set of semantic tools.

## Proposed MCP tools

```text
vault_capabilities
search_vault
read_note
get_note_context
get_note_structure
get_frontmatter
get_backlinks
get_links
plan_changes
apply_changes
undo_changes
execute_template
```

The tools should call the same internal services as HTTP.

## Discovery

`vault_capabilities` should report:

- API version
- Available features
- Required integrations
- Search backend
- Index state
- Permissions
- Limits and quotas
- Optional integrations

## Tool design

Every tool should have:

- A short, stable description
- Explicit input schema
- Structured output
- Stable error codes
- Limits and pagination
- Permission requirements
- Idempotency behavior where it mutates data

Avoid exposing ambiguous raw file operations as the primary agent interface.
