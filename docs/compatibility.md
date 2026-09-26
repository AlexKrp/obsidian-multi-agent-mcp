# Compatibility

The existing Obsidian API and MCP projects can be used as references for:

- Public endpoint contracts
- Smart Connections integration behavior
- MCP operation mapping
- Existing client expectations

The new project should be developed independently with:

- A new plugin identity
- A new API namespace/version
- A new security model
- Shared internal services for HTTP and MCP
- No assumption that the old implementation should be copied verbatim

The existing API can later be considered for a `/legacy/*` compatibility adapter, but it should not define the new core architecture.

## Licensing and attribution

The new project should preserve any required MIT notices if code from the existing MIT-licensed project is copied or adapted. If implementation is independent, the README can still acknowledge the existing project as a behavioral reference.

Do not imply official endorsement or ownership of the original project.
