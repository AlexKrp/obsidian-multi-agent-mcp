# Agent tools

The MCP surface. MCP is a second adapter over the same core as HTTP, served at
`/mcp` on the same listener; see [transport.md](transport.md).

The raw HTTP API may be broad, but the MCP surface exposes a small set of
**semantic** tools. Ambiguous raw file operations are deliberately not exposed as
the primary agent interface.

## Tools

| Tool | Scope | Core or feature |
| --- | --- | --- |
| `vault_capabilities` | any valid credential | Core |
| `read_note` | `vault:read` | Core |
| `get_note_context` | `vault:read` | Core |
| `get_note_structure` | `vault:read` | Core |
| `get_properties` | `vault:read` | Core |
| `get_links` | `links:read` | Core |
| `get_backlinks` | `links:read` | Core |
| `search_vault` | `search:read` | `search` feature |
| `plan_changes` | `vault:read` | `note-write` feature |
| `apply_changes` | `vault:create`, `vault:update` | `changes` feature |
| `undo_changes` | `vault:create`, `vault:update` | `changes` feature |
| `execute_template` | `templates:execute` | `templates` feature |

`get_properties` uses Obsidian's own term for YAML frontmatter rather than the
internal method name, matching the HTTP surface in
[api-contract.md](api-contract.md).

`plan_changes` requires only read scope. Planning reads and computes; it does not
mutate. Requiring write authority to *propose* a change would be wrong.

Every tool calls the same internal service as its HTTP counterpart. The tool
definitions are generated from the same schemas, so a tool cannot describe a
shape the HTTP route does not serve.

## Authentication

MCP uses the same credentials as HTTP: a role credential in the client's
config, and a session the plugin opens when the client connects. There is no more privileged
credential in the system, so there is nothing special to protect MCP from.

An MCP client is a third-party tool holding its credential in a config file on
disk, which makes it the least trusted component in the chain. It receives the
narrowest credential that does the job, not a broad one.

The settings tab provides a **Copy MCP client config** action that mints a fresh
role credential, `reader` unless the user picks `writer`, and copies a ready-made client
configuration snippet. Rotating an MCP credential is a button press.

See [credentials.md](credentials.md).

## Discovery

`vault_capabilities` reports the same payload as `GET /v1/capabilities`:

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
- An explicit input schema, validated at runtime
- Structured output in the shared envelope
- **Stable error codes identical to HTTP** — the same `ApiError`, the same code
  strings, in MCP's own error shape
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
retry after an ambiguous failure safe.
