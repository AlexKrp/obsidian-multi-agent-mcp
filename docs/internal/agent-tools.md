# Agent tools

The MCP surface. MCP is a second adapter over the same core as HTTP, served at
`/mcp` on the same listener; see [transport.md](transport.md).

The raw HTTP API may be broad, but the MCP surface exposes a small set of
**semantic** tools. Ambiguous raw file operations are deliberately not exposed as
the primary agent interface.

## Tools

A tool's name **is** its route's `operationId`, so there is one vocabulary for both adapters.
There are nineteen. Four change notes, `open_note` changes what the user sees, and the rest read:

| Tool | `session` argument | Scope | Core or feature |
| --- | --- | --- | --- |
| `open_session` | the opener's, to open one for a subagent | any role credential or its session | Core |
| `read_capabilities` | optional | none | Core |
| `read_note` | opened when missing | `vault:read`, `links:read` | Core |
| `read_note_links` | opened when missing | `vault:read`, `links:read` | Core |
| `search_text` | opened when missing | `search:read` | Core |
| `search_metadata` | opened when missing | `search:read` | Core |
| `search_semantic` | opened when missing | `search:read` | `search` feature, and the Smart Connections plugin |
| `query_dataview` | opened when missing | `search:read` | `dataview` feature, and the Dataview plugin. Not listed while the feature is off |
| `read_context` | opened when missing | `vault:read`, `search:read` | `context` feature |
| `list_folder` | opened when missing | `vault:read` | Core |
| `list_tags`, `list_properties` | opened when missing | `metadata:read` | Core |
| `find_daily_note` | opened when missing | `vault:read` | Core, and Obsidian's own Daily notes plugin |
| `read_workspace`, `open_note` | opened when missing | `vault:read` | `workspace` feature |
| `change_note` | opened when missing | `vault:update`, or what its operation needs | `changes` feature, and `templates` for a template |
| `plan_changes` | opened when missing | `vault:read`, and `vault:create` for a template | `changes` feature, and `templates` for a template |
| `apply_changes` | opened when missing | `vault:update`, and what the plan lists in `required_scopes` | `changes` feature, and `delete` to delete |
| `undo_changes` | opened when missing | `vault:update`, and `vault:delete` to undo a create | `changes` feature, and `delete` to undo a create |

Left out, because every tool costs context in every agent: `read_note_structure` and
`read_note_properties` (`read_note` with `include=metadata` covers them), `read_revision`
(`read_note` returns the revision, and `apply_changes` the next one), and `read_health`,
`read_search_status`, and `query_audit`, which are for people and scripts over REST. An agent gets the
`change_id` from its own `apply_changes` and reports it, so it needs no search of the history.

The write tools follow the rules in [write-model.md](write-model.md). Planning a change needs only read
scope: it reads and computes, and requiring write authority to *propose* a change would be wrong. There is
no tool for each kind of edit, because eleven tools would cost every agent more context. `change_note` does in one
call what most edits need, also several at once (`edit_note`), and adds text or corrects exact text without reading the note first. `plan_changes` and `apply_changes` are for a whole new text, a delete, or a look at the
diff first. All that write are marked destructive and idempotent, so a client can ask the user first.

**A tool call is a request to the same app, in process.** The MCP adapter holds a second
instance of the HTTP app that listens on nothing, so validation, scopes, features, rate
limits, budgets, the journal, and read counts are the same code rather than a copy. Input
and output schemas are generated from the app's own OpenAPI document. Only the
descriptions are written by hand.

The tool list does not depend on toggles, with one exception: what only helps with Templater or Dataview is
listed only while its switch is on (`optionalInMcp` in `src/toggles.ts`). That is the operation `create_from_template` and the
tool `query_dataview`. The switch decides, not whether the plugin is installed, because plugins load one after another
and the list would change while Obsidian starts. A call to something that is not listed answers `FEATURE_DISABLED`, as any
disabled feature does. A connected client sees the change after it connects again.

The list does depend on the role: a `reader` is not shown the four tools that change notes, because their descriptions are
a third of the list. Nor do the other descriptions send it to them: what only helps a role that changes notes stands apart (`whenWriting` in
`src/adapters/mcp/tools.ts`), and a test checks it.

**The list is under 20 KB with both off and under 22 KB with both on, and a test checks both.** An agent pays for it at every step. A description says when to
use a tool and what goes wrong, once. Inputs that mean the same everywhere share one wording.
A limit in the text comes from the constant that enforces it, so it cannot go stale.

**A repeated call is answered, with a warning.** The third time in a row that a session gets the same answer to the same
call, `meta.warnings` says so. It is never refused: waiting for a change is a good reason to ask again.
A refusal is compared by its code, because the waiting time in it changes.

## Authentication

MCP uses the same role credentials as HTTP, sent on every `/mcp` request. The first answer names a session, which the
agent passes on every later call. See [credentials.md](credentials.md#how-a-session-opens). There is no
more privileged credential in the system, so there is nothing special to protect MCP from.

An MCP client is a third-party tool holding its credential in a config file on
disk, which makes it the least trusted component in the chain. It receives the
narrowest credential that does the job, not a broad one.

The settings tab provides a **Copy MCP client config** action that mints a fresh
role credential, `reader` unless the user picks another role, and copies a ready-made client
configuration snippet. Rotating an MCP credential is a button press.

See [credentials.md](credentials.md).

## Subagents

The main session gives each subagent a session with its own rights and puts the id in the subagent's task. See
[credentials.md](credentials.md#rights-for-each-subagent). What each refusal tells an agent to do:

| `recovery.action` | When | What the agent does |
| --- | --- | --- |
| `open_session` | It never asked to change notes, or chose to read only or one folder | A lead asks once, **without** its session in that call, and goes on with the new one. A subagent reports to its main session |
| `ask_user_to_allow_changes` | The user has not answered | Tells the user, then stops |
| `report_to_user` | The user said no | Reports it, and does not ask again |
| `report_to_opener` | Its main session gave it fewer rights | Reports it to that agent |
| `enable_feature`, `enable_transport`, `mint_credential` | Only the user can change it | Tells the user if the task needs it, and otherwise goes on without |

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
- The caller's own identity, scopes, and expiry. With a `session` that is not live there is none, and a warning says how to open a new one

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

`apply_changes` and `undo_changes` take an `idempotency_key`, recorded in the change journal. For `change_note` the
request itself is the key. A retried `apply_changes` never double-applies, which is what makes a
retry after an ambiguous failure safe. Keys are shared by the whole role, so the tool descriptions tell
agents to use the `change_id`, and `undo ` plus the `change_id` for an undo: two subagents that both chose
`1` would refuse each other.
