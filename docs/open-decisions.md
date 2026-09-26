# Open decisions

Confirm these before implementation:

1. Final product name and plugin ID
2. GitHub organization and repository location
3. Exact supported versions of Smart Connections and Templater
4. Whether the plugin must fully fail to load when dependencies are missing
5. Whether semantic search is always available or only after indexing is ready
6. Whether an explicit lexical fallback is supported
7. Whether remote/LAN access is in scope
8. Whether a legacy API adapter is required
9. Which MCP clients are the first compatibility targets
10. Whether commands and extensions will be supported later

## Current recommendation

```text
New independent project
Agentic Obsidian API identity
Semantic search required and default
Smart Connections and Templater as required integrations
One shared core service behind HTTP and MCP
Explicit dependency and index status
Structured and bounded responses
Plan/apply/undo for writes
Scoped credentials
No silent semantic fallback
No silent concurrent overwrites
```
