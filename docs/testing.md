# Testing

Every semantic-search scenario should be tested through both HTTP and MCP.

Both surfaces must produce equivalent:

- Result paths
- Ordering
- Scores
- Filters
- Limits
- Truncation behavior
- Backend metadata
- Index status
- Error codes

## Semantic-search scenarios

1. Smart Connections available and indexed
2. Smart Connections available but not indexed
3. Smart Connections missing
4. Empty vault
5. Large vault
6. No semantic results
7. Path filters
8. Tag filters
9. Search after a note changes
10. Search while indexing
11. MCP timeout/cancellation
12. API and MCP concurrent searches
13. Provider failure
14. Stale index state
15. Request limits exceeded
16. Templater missing
17. Template execution permissions
18. Concurrent write conflicts
19. Plan expiry
20. Idempotent retries

## Other test categories

### Contract tests

Verify routes, methods, status codes, content types, JSON shapes, error codes, authentication requirements, and pagination.

### Integration tests

Use a disposable Obsidian vault and test actual plugin behavior, Smart Connections integration, Templater integration, and Obsidian API calls.

### Security tests

Test path traversal, unauthorized access, scope violations, oversized bodies, invalid content types, command denial, secret leakage, and CORS behavior.

### Concurrency tests

Test concurrent writes, stale revisions, partial failures, retry behavior, atomic operations, and external edits.
