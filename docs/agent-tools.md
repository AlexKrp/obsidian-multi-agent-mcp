# Agent tools

The MCP surface. MCP is a second adapter over the same core as HTTP, served at
`/mcp` on the same listener; see [transport.md](transport.md).

The raw HTTP API may be broad, but the MCP surface exposes a small set of
**semantic** tools. Ambiguous raw file operations are deliberately not exposed as
the primary agent interface.

## Tools

A tool's name **is** its route's `operationId`, so there is one vocabulary for both adapters.
There are seventeen. Three change notes, `open_note` changes what the user sees, and the rest read:

| Tool | `session` argument | Scope | Core or feature |
| --- | --- | --- | --- |
| `open_session` | no | any role credential | Core |
| `read_capabilities` | optional | none | Core |
| `read_note` | yes | `vault:read`, `links:read` | Core |
| `read_note_links` | yes | `vault:read`, `links:read` | Core |
| `search_text` | yes | `search:read` | Core |
| `search_metadata` | yes | `search:read` | Core |
| `search_semantic` | yes | `search:read` | `search` feature, and the Smart Connections plugin |
| `read_context` | yes | `vault:read`, `search:read` | `context` feature |
| `list_folder` | yes | `vault:read` | Core |
| `list_tags`, `list_properties` | yes | `metadata:read` | Core |
| `find_daily_note` | yes | `vault:read` | Core, and Obsidian's own Daily notes plugin |
| `read_workspace`, `open_note` | yes | `vault:read` | `workspace` feature |
| `plan_changes` | yes | `vault:read`, and `vault:create` for a template | `changes` feature, and `templates` for a template |
| `apply_changes` | yes | `vault:update`, and what the plan lists in `required_scopes` | `changes` feature, and `delete` to delete |
| `undo_changes` | yes | `vault:update`, and `vault:delete` to undo a create | `changes` feature, and `delete` to undo a create |

Left out, because every tool costs context in every agent: `read_note_structure` and
`read_note_properties` (`read_note` with `include=metadata` covers them), `read_revision`
(`read_note` returns the revision, and `apply_changes` the next one), and `read_health`,
`read_search_status`, and `query_audit`, which are for people and scripts over REST. An agent gets the
`change_id` from its own `apply_changes` and reports it, so it needs no search of the history.

The write tools follow the rules in [write-model.md](write-model.md). Planning a change needs only read
scope: it reads and computes, and requiring write authority to *propose* a change would be wrong. There is
one tool for each step, not one for each kind of edit, because eleven tools would cost every agent more
context. Applying and undoing are marked destructive and idempotent, so a client can ask the user first.

**A tool call is a request to the same app, in process.** The MCP adapter holds a second
instance of the HTTP app that listens on nothing, so validation, scopes, features, rate
limits, budgets, the journal, and read counts are the same code rather than a copy. Input
and output schemas are generated from the app's own OpenAPI document. Only the
descriptions are written by hand.

The tool list never depends on toggles. A disabled feature answers `FEATURE_DISABLED`.

## Authentication

MCP uses the same role credentials as HTTP, sent on every `/mcp` request. An agent then calls
`open_session` and passes the returned id to every tool that reads the vault. There is no
more privileged credential in the system, so there is nothing special to protect MCP from.

An MCP client is a third-party tool holding its credential in a config file on
disk, which makes it the least trusted component in the chain. It receives the
narrowest credential that does the job, not a broad one.

The settings tab provides a **Copy MCP client config** action that mints a fresh
role credential, `reader` unless the user picks `writer`, and copies a ready-made client
configuration snippet. Rotating an MCP credential is a button press.

See [credentials.md](credentials.md).

## Discovery

`read_capabilities` reports the same payload as `GET /v1/capabilities`:

- API version and plugin version
- Core capabilities
- Every feature with its state, required scopes, missing dependencies, and the
  reason it is unavailable
- Transports and whether each is enabled
- Search backend and index state
- **Limits and quotas** — budgets, file-read burst and refill, concurrency, and
  deadline — so a tool-using agent can pace itself rather than being cut off
- The caller's own identity, scopes, and expiry

An agent learns what it may do and what things cost in one call. `limits` is not
an afterthought here: an MCP client cannot discover a rate limit by reading the
settings UI, and a tool that gets throttled with no warning looks broken.

## Tool design

Every tool has:

- A short, stable description
- An explicit input schema, validated at runtime by the app, so a refusal keeps its code and hint
- Structured output in the shared envelope, repeated as text for clients that read only text
- **Stable error codes identical to HTTP** — the same `ApiError`, the same code
  strings, in the same envelope, marked `isError: true`
- Declared limits and pagination, including `truncated` and `omitted`
- Stated permission requirements
- Idempotency behaviour where it mutates data

## The same guarantees, not a reduced set

An MCP tool call is subject to the identical check order — transport, auth,
feature gate, scope — and draws on the identical budget. Rate limits, read
volumes, and the in-flight cap key on `credential_id` in **core**, not per
adapter, so a client cannot escape its budget by switching transports.

Responses carry the same `truncated` and `omitted` declarations as HTTP. An agent
using MCP gets no weaker a guarantee than one using REST, which is the whole
point of one core behind two adapters.

## Idempotency

Tools that mutate accept an `idempotency_key` argument, recorded in the change
journal. A retried `apply_changes` never double-applies, which is what makes a
retry after an ambiguous failure safe. Keys are shared by the whole role, so the tool descriptions tell
agents to use the `change_id`, and `undo ` plus the `change_id` for an undo: two subagents that both chose
`1` would refuse each other.
