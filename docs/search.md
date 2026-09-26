# Semantic search

Semantic search is a core API feature, not an optional add-on.

## Endpoint

The primary endpoint should default to semantic mode:

```http
POST /v1/search
```

Request:

```json
{
  "query": "What are the open decisions for the next API release?",
  "mode": "semantic",
  "limit": 20
}
```

## Modes

```text
semantic
hybrid
text
metadata
```

The default is `semantic`.

The server must not silently present lexical results as semantic results. If Smart Connections is unavailable, return a clear error unless an explicit fallback was requested.

```json
{
  "mode": "text",
  "query": "API release"
}
```

## Result shape

Results should be compact and context-rich:

```json
{
  "ok": true,
  "data": {
    "results": [
      {
        "path": "Projects/Obsidian/Release Plan.md",
        "title": "Release Plan",
        "score": 0.91,
        "snippet": "The next release focuses on API stability and semantic retrieval.",
        "headings": ["Goals", "Release Plan"],
        "frontmatter": { "status": "active" },
        "updated_at": "2026-09-25T10:30:00Z",
        "content_hash": "sha256:abc123"
      }
    ],
    "next_cursor": null
  },
  "meta": {
    "request_id": "req_123",
    "search": {
      "requested_mode": "semantic",
      "used_mode": "semantic",
      "provider": "smart-connections",
      "index_revision": "index_123",
      "degraded": false,
      "truncated": false
    }
  }
}
```

The response must tell the agent:

- Which mode was requested
- Which mode was used
- Which provider produced the result
- Whether the index is stale
- Whether results were truncated
- Whether a fallback occurred
- How to request the next page

## Index freshness

Semantic search freshness is part of the API contract.

Track:

```text
vault_revision
index_revision
last_indexed_at
pending_changes
stale
```

Example:

```json
{
  "semantic_search": {
    "status": "indexing",
    "vault_revision": "vault_20",
    "index_revision": "index_19",
    "pending_changes": 14,
    "stale": true
  }
}
```

The agent should be able to wait, continue with a warning, request an explicit fallback, or report that results are stale.

## Search status endpoint

```http
GET /v1/search/status
```

This should report backend, indexing state, index revision, freshness, and limits.
