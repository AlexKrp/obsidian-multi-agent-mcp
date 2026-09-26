# Integrations

## Smart Connections

Smart Connections is required for:

- Semantic search
- Context retrieval
- Semantic index status and freshness

The existing API/MCP integration can be used as a behavioral reference. The new project should not duplicate Smart Connections' embedding or indexing logic unnecessarily.

## Templater

Templater is required for:

- Template execution
- Agent-generated note workflows
- Template-based content operations

## Capability discovery

Dependency state must be available through:

```http
GET /v1/capabilities
```

Example:

```json
{
  "api_version": "v1",
  "dependencies": {
    "smart_connections": {
      "required": true,
      "installed": true,
      "enabled": true,
      "ready": true,
      "role": "semantic_search"
    },
    "templater": {
      "required": true,
      "installed": true,
      "enabled": true,
      "ready": true,
      "role": "template_execution"
    }
  },
  "features": {
    "semantic_search": { "available": true },
    "context_retrieval": { "available": true },
    "template_execution": { "available": true }
  }
}
```

The preferred behavior is for the plugin to load and report missing capabilities. A strict hard-fail is possible, but it must clearly identify the missing plugin and recovery steps.

## Dependency errors

Use stable errors rather than generic internal errors:

```text
SMART_CONNECTIONS_UNAVAILABLE
SMART_CONNECTIONS_NOT_READY
TEMPLATER_UNAVAILABLE
TEMPLATER_NOT_READY
```

The capability response should distinguish `installed`, `enabled`, and `ready`. A plugin may be installed but still be indexing or unavailable.
