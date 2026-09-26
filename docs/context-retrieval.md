# Context retrieval

The API should provide context separately from LLM generation.

## Endpoint

```http
POST /v1/context
```

A response may contain:

- Note path
- Note revision
- Relevant sections
- Headings
- Related notes
- Link relationships
- Truncation information
- Content source and provenance

## Provider independence

The plugin should not require a specific LLM provider and should not silently send vault data to a third party. Search and context retrieval should remain provider-independent, with optional semantic integrations.

The context service may combine:

- Semantic search results
- Exact note content
- Heading structure
- Frontmatter/properties
- Backlinks and outgoing links
- Related notes
- Tasks and tags

## Bounded context

Context requests should support explicit limits:

```json
{
  "query": "What decisions are still open?",
  "max_bytes": 50000,
  "max_items": 20
}
```

The response must state whether content was truncated and provide a continuation cursor when possible.
