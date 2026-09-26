# API contract

## Initial endpoints

```text
GET  /v1/capabilities
GET  /v1/health
GET  /v1/search/status

POST /v1/search
POST /v1/context

GET  /v1/notes/{path}
GET  /v1/notes/{path}/structure
GET  /v1/notes/{path}/frontmatter
GET  /v1/notes/{path}/links
GET  /v1/notes/{path}/backlinks

POST /v1/changes/plan
POST /v1/changes/apply
POST /v1/changes/undo

GET  /v1/jobs/{job_id}
GET  /v1/audit
```

The first milestone is a working semantic vault search through both HTTP and MCP.

## Response envelope

Success:

```json
{
  "ok": true,
  "data": {},
  "meta": {
    "request_id": "req_123",
    "api_version": "v1",
    "warnings": []
  }
}
```

Error:

```json
{
  "ok": false,
  "error": {
    "code": "REVISION_CONFLICT",
    "message": "The note changed after it was read",
    "retryable": false,
    "recovery": {
      "action": "read_latest",
      "tool": "vault_read",
      "parameters": { "path": "Projects/Roadmap.md" }
    }
  },
  "meta": { "request_id": "req_123" }
}
```

## Stable error codes

```text
AUTH_REQUIRED
PERMISSION_DENIED
FEATURE_DISABLED
NOTE_NOT_FOUND
INVALID_PATH
INVALID_ARGUMENT
REVISION_CONFLICT
PLAN_EXPIRED
WRITE_CONFLICT
RATE_LIMITED
RESULT_LIMIT_EXCEEDED
INTEGRATION_UNAVAILABLE
COMMAND_NOT_ALLOWED
TEMPLATE_NOT_ALLOWED
EXTENSION_NOT_INSTALLED
FILE_TOO_LARGE
UNSUPPORTED_MEDIA_TYPE
INTERNAL_ERROR
```

## Feature availability

Capability is split into an always-on core and toggleable features. A capability
that is not part of the core is a feature, and every feature starts disabled.

`GET /v1/capabilities` is the discovery endpoint. It reports the core surface and
every feature with its state, required scopes, dependencies, and — when the
feature cannot be used — a reason of either `FEATURE_DISABLED` or
`INTEGRATION_UNAVAILABLE` plus the missing plugins.

Calling a disabled feature returns `FEATURE_DISABLED` with a recovery hint naming
the feature. It never returns 404, an empty result, or a partial response.

```json
{
  "ok": false,
  "error": {
    "code": "FEATURE_DISABLED",
    "message": "The \"Semantic search\" feature is disabled.",
    "retryable": false,
    "recovery": {
      "action": "enable_feature",
      "tool": "capabilities",
      "parameters": { "feature": "search" }
    }
  },
  "meta": { "request_id": "req_123", "api_version": "v1", "warnings": [] }
}
```

The two reasons are deliberately distinct. `FEATURE_DISABLED` means the user has
not opted in and can fix it. `INTEGRATION_UNAVAILABLE` means a required plugin is
not installed or not ready, and the response names which one. Neither is ever
reported as a generic server error.

## Pagination and limits

Search and retrieval operations should support:

```json
{
  "max_bytes": 50000,
  "max_items": 20,
  "cursor": null
}
```

Responses must state when content was truncated:

```json
{
  "truncated": true,
  "returned_bytes": 50000,
  "next_cursor": "cursor_123"
}
```

Agents must be able to distinguish complete results from partial results.
