# API contract

The `/v1` HTTP surface. MCP exposes the same services as semantic tools; see
[agent-tools.md](agent-tools.md). Both share the envelope defined here.

This document is generated-adjacent: routes are defined once as schemas and the
OpenAPI document is produced from them, so this file describes the contract and
the code cannot disagree with it. `task contract:check` enforces that.

## Principles

The API is judged against two priorities, in order.

1. **Durable contracts.** What exists here stays. Adding an optional field is not
   a breaking change; removing or renaming one is, and requires a new version
   namespace. Rewriting the implementation must not move this contract.
2. **Token safety.** Every byte returned is spent from an agent's context window.
   Budgets are in bytes, truncation is always declared, and omitted items are
   always named.

## Addressing vault paths

Vault paths are multi-segment and may contain spaces, so they are passed as a
**query parameter**, not a path segment.

```http
GET /v1/note?path=Projects%2FObsidian%2FRelease%20Plan.md
```

This is unambiguous in Hono, valid in OpenAPI, and requires no
percent-encoding judgement from the client. An agent has exactly one correct way
to call it: percent-encode the whole path as a single query value.

Opaque single-segment identifiers, such as `template_id`, use ordinary path
parameters.

**An unknown field is refused**, with `INVALID_ARGUMENT` and its name, in a query and in a body. Ignoring a misspelt
limit would cost an agent the whole answer it tried to avoid. The two routes without parameters,
`GET /v1/capabilities` and `GET /v1/workspace`, ignore everything they are sent.

**No trailing slashes, anywhere.** Inconsistent trailing slashes are a reliable
source of unexplained 404s.

## Endpoints

```text
GET  /v1/capabilities
POST /v1/sessions
GET  /v1/health
GET  /v1/audit

GET  /v1/note?path=&content_from=&section=
GET  /v1/revision?path=
GET  /v1/note/structure?path=
GET  /v1/note/properties?path=
GET  /v1/note/links?path=&direction=out|in|both

GET  /v1/folder?path=
GET  /v1/tags
GET  /v1/properties
GET  /v1/daily-note?date=
GET  /v1/workspace
POST /v1/workspace/open

POST /v1/search/text
POST /v1/search/metadata
POST /v1/search/semantic
POST /v1/search/dataview
GET  /v1/search/status

POST /v1/context

POST /v1/changes
POST /v1/changes/plan
POST /v1/changes/apply
POST /v1/changes/undo
```

Search is split by path rather than by a `mode` parameter, so the URL itself
guarantees what the caller receives, and a mode this version cannot serve is not
offered at all.

Word and property search are core: no plugin, no toggle, no index. `POST /v1/search/semantic` needs the `search`
feature and the Smart Connections plugin, `POST /v1/search/dataview` the `dataview` feature and the Dataview plugin. See [search.md](search.md).

`properties` is Obsidian's own term for YAML frontmatter. The API uses
Obsidian's vocabulary rather than the internal method name.

`links` carries a `direction` parameter defaulting to `out`. `in` and `both`
cover backlinks; there is no separate `/backlinks` resource, because a link graph
has a direction rather than two kinds of links, and one call is one round trip
instead of two.

### Required scopes are part of the contract

Every operation declares the scopes a caller must hold, as an operation-level
OpenAPI extension:

```json
"x-scopes": ["vault:read"]
```

It is in the generated document rather than in a side table because the document
is what an agent imports: a scope declared somewhere else is a scope an agent
cannot read. A route that requires no credential declares nothing — `x-scopes` is
absent from `GET /v1/capabilities`, which is reachable unauthenticated, and from
`POST /v1/sessions`, which takes a role credential whatever its scopes.

Every value must exist in `src/core/auth/scopes.ts`, which mirrors the scope list
in [credentials.md](credentials.md). `task contract:check` fails the gate for one
that does not, and `scopeExtension()` makes it a type error first. `FeatureToggle.scopes`
is typed as `Scope` for the same reason: a scope misspelled in the registry is caught
by the compiler rather than by a check that only runs later.

### Which scopes a read needs

Declared, rather than inferred per route:

| Operation | Scopes | Why |
| --- | --- | --- |
| `/v1/capabilities` | none | Reachable without a credential, by design — discovery must not require one |
| `/v1/sessions` | none | Takes a role credential instead of a session, and grants only what the role already holds |
| `/v1/health` | `metadata:read` | Reports vault-derived state, so it is not free to anyone |
| `/v1/audit` | `metadata:read` | Reads the change journal, which attributes operations to credentials |
| `/v1/note`, `/v1/note/structure` | `vault:read`, `links:read` | Returns link counts, which is the whole-vault graph |
| `/v1/revision`, `/v1/note/properties` | `vault:read` | Reads one file and returns nothing about the graph |
| `/v1/folder`, `/v1/daily-note` | `vault:read` | Names files and reads none |
| `/v1/tags`, `/v1/properties` | `metadata:read` | Names and counts from the index |
| `/v1/workspace`, `/v1/workspace/open` | `vault:read` | Also needs the `workspace` feature, because it shows what the user is looking at |
| `/v1/changes` | the scope of the operation | One small change in one step |
| `/v1/changes/plan` | `vault:read` | Works out a change and makes none |
| `/v1/changes/apply` | `vault:update`, and the scope of the operation | See [write-model.md](write-model.md#structured-operations) |
| `/v1/changes/undo` | `vault:update` | Puts back what a change replaced |

`/v1/revision` deserves the note. It returns a hash and a stat and no content, so it
looks cheaper than `/v1/note` — but a revision is a hash *of content*, so an unscoped
caller could fingerprint the entire vault one note at a time and learn which files exist
and when they changed without ever reading one. Cheap is not the same as harmless.

`links:read` is separate from `vault:read` because the two answer different questions:
which files can this caller read, and may they see the shape of the graph? A credential
wanting note contents has no reason to enumerate who links to them.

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
      "tool": "read_note",
      "parameters": { "path": "Projects/Roadmap.md" }
    }
  },
  "meta": { "request_id": "req_123", "api_version": "v1", "warnings": [] }
}
```

**When `recovery` has a `tool`, that tool takes `parameters` as they are.** With `send_again_with` they replace fields of the call before. When the
caller has to correct its own call, or a person has to act, there is no `tool`, and `parameters` only describes: the field, or the feature. Two
tests hold this: every refusal in the MCP tests is checked, and `tests/contract/recovery.test.ts` follows each hint to its end.

**A refusal names every mistake it can see.** One mistake has its own code and hint. Several are one `INVALID_ARGUMENT` with `fields` and every
message (`src/core/checks.ts`). It comes in up to three steps: unknown fields and wrong types, then the rules for one value, such as a path or a
limit, then what needs the vault.

`request_id` is always server-generated. Adapters serialise exactly this shape,
so an agent parses one structure regardless of transport.

## Stable error codes

```text
AUTH_REQUIRED
PERMISSION_DENIED
TRANSPORT_DISABLED
FEATURE_DISABLED
FILE_LOCKED
NOTE_NOT_FOUND
OPERATION_NOT_FOUND
INVALID_PATH
INVALID_ARGUMENT
REVISION_CONFLICT
PLAN_EXPIRED
WRITE_CONFLICT
JOURNAL_UNAVAILABLE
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

A code is added here in the same change that introduces it.

Codes that name a recoverable condition with a distinct remedy are never
collapsed into a generic one. `TRANSPORT_DISABLED` (turn on the listener),
`FEATURE_DISABLED` (user enables the feature), `PERMISSION_DENIED` (ask the user
to mint a credential with the named scopes), and `FILE_LOCKED` (a peer is working
here) each point somewhere different, so they stay distinct. A bare 404 is never
used for a thing that exists but is switched off.

`OPERATION_NOT_FOUND` and `NOTE_NOT_FOUND` are the clearest case of that rule. Both
answer 404, and collapsing them would send an agent hunting for a missing note when
it in fact named an endpoint this build does not serve — a wrong turn entirely rather
than a dead end. The first names the path; the second names the file. `OPERATION_NOT_FOUND`
carries a recovery hint pointing at `GET /v1/capabilities`, which lists what this
build actually serves, because that is where the answer is.

A path that names a **folder** is also `NOTE_NOT_FOUND`, and that is deliberate
rather than an oversight. `getFileByPath` resolves a `TFile | null`, so a folder
answers `null` exactly as a missing file does, and nothing downstream distinguishes
them. Distinguishing them would need a second code that means "this exists, and it is
not a note" — a distinction an agent cannot act on differently, since the only thing
to do with a folder is to read a note inside it. The `search_metadata` recovery hint
points at the right place either way. (`docs/internal/audit-obsidian-api.md` OBS-API-010.)

`PERMISSION_DENIED` names its remedy in human terms, because no API endpoint
creates or widens a role credential:

```json
"recovery": {
  "action": "mint_credential",
  "parameters": { "scopes": ["vault:update"] }
}
```

The message says it in words: ask the user to create one that does, in Obsidian settings → Multi-Agent MCP → Credentials.

## Contention metadata

**Deferred, and served by no route.** A team's lead assigns notes, so locks would
duplicate that. `FILE_LOCKED` stays reserved in the published error enum. The shape
below is what locks would use if contention brings them back; see
[concurrency.md](concurrency.md#file-locks-are-advisory).

`meta.lock` reports who holds a contended path, so a collision is legible rather
than mysterious. It appears on success and on failure alike, which keeps the
field uniform:

```json
"lock": {
  "path": "Projects/Roadmap.md",
  "holder": {
    "credential_id": "cred_7f3a",
    "label": "research agent",
    "tier": "scoped"
  },
  "acquired_at": "2026-09-26T14:03:11Z",
  "expires_at": "2026-09-26T14:04:11Z",
  "age_ms": 19000,
  "ttl_ms": 60000,
  "wait_ms": 41000
}
```

`tier` is included because it changes how long a peer should wait: an interactive
agent and a long-lived automation warrant different patience. `wait_ms` is
precomputed so the caller does no arithmetic, matching `retry_after` on
`RATE_LIMITED`.

A write meeting a held lock returns `FILE_LOCKED` with `retryable: true` and a
`wait_for_lock` recovery hint. **A lock never gates correctness** — the revision
precondition remains the only enforcement, so re-reading and retrying is both the
bypass and the correct response. See [concurrency.md](concurrency.md).

Credential labels are therefore visible to other credentials. That is a
deliberate disclosure, recorded rather than incidental.

## Pagination, limits, and truncation

Every content-bearing operation accepts and reports:

```json
{ "max_response_bytes": 50000, "max_results": 20, "cursor": null }
```

**Bytes are the honest unit.** Item counts are a proxy; characters are what fill
a context window. Both are accepted, and the response reports what each cost.

`max_response_bytes` is bounded by the published `max_bytes_per_response` and
exceeding it is `RESULT_LIMIT_EXCEEDED`. **`max_results` currently has no published
ceiling of its own**, and none is invented: the byte ceiling bounds the response
regardless, so a second number would be a limit an agent could reason about and the
server would not enforce. One that wants `max_results` to be published states the
value here and in `src/core/limits.ts` together — a ceiling the document states and
the code does not apply is worse than none, because an agent will pace itself
against it.

### The three budget knobs, and what each one bounds

Every content-bearing operation takes `max_response_bytes` and `max_results`, and each
means one thing everywhere it appears:

| Knob | Bounds | Unit | Default |
| --- | --- | --- | --- |
| `max_response_bytes` | the **payload** — `data`, not the envelope | bytes | `max_bytes_per_response`, also its ceiling. 4,000 on `plan_changes`, where only the diff counts |
| `max_results` | the items one response carries | items | 20 on search and context, 100 on links, folders, tags, and properties |
| `max_inbound_rows` | the indexed rows the **inbound link walk** may visit | rows | `max_link_rows_walked` (50000) |

**A page never sends an agent in a circle.** A cursor still works after the vault changed, and a warning then says
that an entry may be missing or appear twice. Refusing it would start the agent again at every edit. An entry that is
too big for a whole page is named in `omitted`, and the cursor moves past it. A cursor for another question is refused.

**Only `max_response_bytes` has a published ceiling**, and exceeding it is
`RESULT_LIMIT_EXCEEDED`. The other two are defaults, not ceilings: a larger value is honoured.

That is deliberate rather than an omission, and it follows from what each walk costs.
`max_inbound_rows` bounds an iteration of `metadataCache.resolvedLinks`, which is **already in
memory** — one map lookup per row, no file read. `max_files_per_request` therefore never governed
it, which is why the walk's own limit is published separately as `max_link_rows_walked` rather
than reusing that number under a second name. What actually bounds the walk is
`request_deadline_ms` and `concurrent_scans`, both of which it is subject to.

`/v1/context` walks the same number of rows for its links. Separately, it considers only the 200
strongest candidates as neighbours, because each one costs an `mtime` stat, which is real I/O.
See [phase-1-issues.md](phase-1-issues.md), F13.

`max_inbound_rows` appears on **`GET /v1/note/structure` and `GET /v1/note/links` only** —
the two operations that walk the link index. It is separate from `max_results` because the walk
is a cost of *work* and the response is a cost of *size*: while one knob served both, asking
for a smaller page silently abandoned the walk and capping the walk silently capped the page.
The walk is charged one item per row and **no bytes**, because a row the response never
serialises cost nothing in bytes.

`GET /v1/note` runs the same walk but publishes no `max_inbound_rows`: there is no knob to
price it with, and inventing an unpublished ceiling would be worse than leaving the walk on
the page budget.

`GET /v1/note/properties` publishes no `max_inbound_rows` either — it never walks. Its query
parameters are otherwise identical to `/v1/note/structure`'s, and it carries a separately named
schema (`NotePropertiesQuery`) for exactly that reason.

**Adding a ceiling to either knob would be a contract change, not a schema `.max()`.** A
`.max()` answers 400, which tells an agent to fix a request that was not wrong; the real answer
would be 413, which is `requireAcceptableByteBudget`'s shape. Neither is warranted while the
walk is memory-only. Recorded rather than left for a reader to infer.

### What `returned_bytes` reports, and why it can exceed what you asked for

`returned_bytes` — and `meta.budget.returned_bytes`, which is the same number — is the
**serialised size of the whole response**, envelope included. `max_response_bytes` bounds
the payload. The two are different quantities, so on a tight budget `returned_bytes`
comes back larger than `requested_bytes`, by roughly one envelope.

That is deliberate. `docs/internal/audit-repository.md` R-006 found the number was previously the
sum of what each part was charged in isolation, so key names, braces, `warnings`,
`omitted` and the rest of `meta` were free — it under-reported on 100% of responses by
10–15%, silently, and in the direction that spends an agent's context window. An agent
pacing itself from a number that is too large throttles early and loses a little budget;
one pacing itself from a number that is too small spends the window it came here to
protect. The honest measurement is preferred over the convenient one.

`meta.omitted` is charged, and that is the member a caller can grow without bound:
`max_results` has no ceiling, so the omission list used to be free no matter how long it
grew. If `omitted` is what is crowding your budget, raise `max_response_bytes` and count
the omissions against it — they are now in the number.

Every response states whether it was truncated and **names what it omitted**:

```json
"meta": {
  "truncated": true,
  "returned_bytes": 50000,
  "next_cursor": "cursor_123",
  "omitted": [
    { "path": "Projects/Old-Plan.md", "reason": "max_items" },
    { "path": "Projects/Archive.md", "reason": "max_bytes" }
  ]
}
```

### `max_items` and `max_bytes` are also omission reasons — a different namespace

The two request knobs used to carry these names. They no longer do, but the **response**
vocabulary did not move, and the overlap is deliberate rather than accidental:

| Namespace | Where it appears | Renamed? |
| --- | --- | --- |
| Request knobs | `max_response_bytes`, `max_results`, `max_inbound_rows` | yes |
| **Omission reasons** | `meta.omitted[].reason` below | **no** |
| **Published limits** | `max_bytes_per_response` in `GET /v1/capabilities` | **no** |

So a response can carry `"reason": "max_items"` while the request that produced it asked for
`max_results`. **The reason names the *kind* of limit that bit; the knob names the field the
caller sends.** Conflating them would make a refusal name a parameter that no longer exists,
and an omission reason unmatchable against the request that caused it.

Omission reasons are drawn from a fixed set:

```text
max_items      max_bytes      deadline      rate_limit
path_filter    depth_limit    cursor        not_cached
retention
```

`retention` is the one reason the caller did not cause: the change journal dropped entries
to stay inside its published retention bound, so this history is incomplete however the
request was written. Every other reason names something the caller can change.

Note `returned_items` on the four note routes is always `0`, also when the note is returned: it counts the entries of a list, and a note is not one.
An inbound row is a *line* in a graph, charged bytes like `outbound` and `unresolved`, not an
item — so `returned_items` reports what the caller received, and the walk's own cost is spent
against `max_inbound_rows` and does not appear there.

This is the single most important property in the contract. An agent that cannot
distinguish a complete result from a partial one will confidently report a
half-answer as a whole one. Declaring the gaps — and naming them — is what lets
the caller decide whether the answer is good enough, or ask for the rest.

## Capabilities and discovery

`GET /v1/capabilities` is reachable **without a credential** and reports core
capabilities, feature availability with reasons, transports, and limits. It leaks
nothing sensitive.

When authenticated it additionally reports the caller, so one round trip tells an
agent what exists, what it may do, and what things cost:

```json
{
  "ok": true,
  "data": {
    "api_version": "v1",
    "plugin_version": "0.0.0",
    "core": ["response-envelope", "capabilities", "health",
             "note-read", "revision-read", "audit-read"],
    "features": [
      {
        "id": "search",
        "label": "Semantic search",
        "enabled": false,
        "unavailable_reason": "FEATURE_DISABLED",
        "missing_dependencies": [],
        "required_scopes": ["search:read"],
        "hot_reloadable": true
      }
    ],
    "transports": [
      { "id": "rest", "enabled": true,  "base_path": "/v1" },
      { "id": "mcp",  "enabled": false, "base_path": "/mcp" }
    ],
    "limits": {
      "max_files_per_request": 2000,
      "max_bytes_per_response": 50000,
      "max_link_rows_walked": 50000,
      "file_reads": {
        "per_credential": { "burst": 2000, "refill_per_second": 500 },
        "global": { "burst": 10000, "refill_per_second": 2000 }
      },
      "concurrent_scans": { "per_credential": 1, "global": 3 },
      "request_deadline_ms": { "default": 5000, "ceiling": 30000 },
      "in_flight_wait_ms": 2000
    },
    "caller": {
      "credential_id": "sess_91be",
      "label": "research agent",
      "tier": "session",
      "scopes": ["vault:read", "metadata:read", "search:read", "links:read"],
      "expires_at": "2026-09-26T15:02:58.000Z"
    }
  },
  "meta": { "request_id": "req_1", "api_version": "v1", "warnings": [] }
}
```

`caller` is **absent** when the request carries no usable token, not null: a `null` block
would suggest a caller that exists but declined to identify itself. Over MCP it is also absent, with a warning, when the
`session` named is not live. `last_used_at` is left
out because, for a session, it is always the time of this very request.

The transport ids are `rest` and `mcp`. `rest` rather than `http` so that one
name covers the surface regardless of the scheme it eventually serves over: TLS
arrives in Phase 7 as an addition to the `servers` block, not as a renamed
transport, and the same id appears in the `enable_transport` recovery hint that
refuses a disabled one.

## Sessions

`POST /v1/sessions` exchanges a role credential, created by the user in settings, for a
session. Every other route except `GET /v1/capabilities` needs one, sent as
`Authorization: Bearer <token>`. The body is `{}` or `{ "name": "research-2" }`, and the
answer is `201`:

```json
{
  "credential_id": "sess_91be",
  "parent_id": "cred_7f3a",
  "label": "research agent",
  "name": "research-2",
  "scopes": ["vault:read", "metadata:read", "search:read", "links:read"],
  "expires_at": "2026-09-26T15:02:58.000Z",
  "token": "aic_…"
}
```

Open one per agent: limits and the journal are kept per session. On `AUTH_REQUIRED` with an
`open_session` recovery hint, open a new one. An eleventh live session on one role
credential is refused with `RATE_LIMITED`. See [credentials.md](credentials.md).

## Note reads

`GET /v1/note?path=` answers "what is this note" in **one call**: content,
revision, properties, tags, headings, and link counts. Sub-resources exist for
when more detail is needed, not as a prerequisite for understanding the note.

```json
{
  "ok": true,
  "data": {
    "path": "Projects/Roadmap.md",
    "revision": "sha256:9f2c…",
    "mtime": 1758800000000,
    "size": 4821,
    "properties": { "status": "active" },
    "tags": ["project/obsidian"],
    "headings": [{ "level": 1, "text": "Goals" }],
    "content": "…",
    "links": { "outbound": 7, "inbound": 3, "unresolved": 1 }
  },
  "meta": { "request_id": "req_9", "api_version": "v1", "warnings": [] }
}
```

`?include=` lets a caller ask for less, which matters when skimming hundreds of
notes. `?include=metadata` returns properties, tags, headings, and link counts
with no body.

> **Snapshot guarantee.** Content and structure in a single response are derived
> from the same revision of the file. Structure is parsed from the returned
> bytes, never from the eventually-consistent metadata cache. See
> [concurrency.md](concurrency.md).

`size` is the byte length of the content in this response, not a stat taken
beside it. A stat fetched separately describes a different instant, and a note
can change in between — so `size: 412` beside 430 bytes of content would be
arithmetically self-contradictory with no way for an agent to tell which is
right. The same applies to `mtime`: it describes the bytes that were read.

`links` is the one field sourced from the metadata cache, and it declares that
as `"source": "metadata_cache"`. Counting inbound links means scanning the whole
forward-link table, because Obsidian keys it by source and exposes no backlink
helper; that scan is budgeted and its truncation is declared.

`revision` is a content hash, not a cache or timestamp value, so it is a valid
write precondition.

`?include=` accepts exactly one value, `metadata`, which returns properties,
tags, headings and link counts with no body. A wider vocabulary belongs to
`POST /v1/context`, which has its own `include` and its own parts; two `include`
parameters under one name with two vocabularies would be a trap rather than a
convenience. An unrecognised value is refused with `INVALID_ARGUMENT` naming the
accepted set, and the rejected value is not echoed back.

### Long notes

A note whose text does not fit the byte budget comes with the first part of it and a `content_range`. `meta.truncated` is
true, `meta.omitted` names `content`, and a warning gives the next `content_from`. Only when not even one character fits is there no
`content`. Read on in parts with `?content_from=`, a character offset:

```json
{ "content": "…", "content_range": { "from": 0, "to": 49120, "total": 105040 } }
```

- A part holds as many whole lines as fit. Only a line longer than the budget is cut inside.
- While `to` is less than `total`, ask again with `content_from` set to `to`.
- Each part carries `revision`. If it changes on the way, start again.
- `?section=Tasks` reads one section, subsections included. When several headings read "Tasks", put the ones above it
  first: `?section=Project A > Tasks`. A heading that is not there is refused with the list of headings, so one more
  call finds it. `total` is then where the section ends.
- Offsets are the ones in `headings[].offset`.
- A part carries no properties, headings, or links: the first read gave them.

## Looking around

| Route | Answers |
| --- | --- |
| `GET /v1/folder` | What is directly inside a folder: subfolders with their number of notes, then files, attachments included |
| `GET /v1/tags`, `GET /v1/properties` | Which names are in use, and in how many notes, most used first |
| `GET /v1/daily-note` | Where the note for a day is, whether it exists, and which template is set |
| `GET /v1/workspace` | Which file is in front, and which others are open |
| `POST /v1/workspace/open` | Shows a file to the user, in the tab that already has it or a new one |

The first three take `max_response_bytes`, `max_results` (100), and `cursor`. Tags and properties are counted
per spelling, and a nested tag only for itself, so an agent sees what is written. A note Obsidian has not
indexed yet is not counted, and a warning says so.

The daily note follows the core Daily notes plugin only. When that is off, the answer is
`INTEGRATION_UNAVAILABLE`. The route creates nothing; a missing note is created with `create_file`.

## Links

`GET /v1/note/links?path=&direction=both`

```json
{
  "ok": true,
  "data": {
    "path": "Projects/Roadmap.md",
    "direction": "both",
    "outbound": [
      { "target": "Projects/Research.md", "link_count": 3, "resolved": true }
    ],
    "inbound": [
      { "source": "Index.md", "link_count": 1 }
    ],
    "unresolved": [
      { "linktext": "Some Missing Note", "from": "Projects/Roadmap.md" }
    ]
  },
  "meta": { "request_id": "req_7", "api_version": "v1", "warnings": [] }
}
```

The links come in pages, 100 at a time unless `max_results` says otherwise: `outbound`, then `unresolved`, then
`inbound`, with the rest behind `meta.next_cursor`. A list that the page holds nothing of is absent, and an empty
one means the note has none. `path_prefix` keeps only the links to or from notes in one folder. It leaves out
`unresolved`, because a target that does not exist is in no folder.

`outbound` and `unresolved` cover the note's text and its properties, read from the bytes of this request, so an agent sees a
link it has just written. What counts as a link is what Obsidian counts: in a property, only a value that is a link as a
whole, also in a list or a nested property. Properties with broken YAML have none. `linktext` is the destination as written,
with its percent-encoding, and the lookup uses the decoded form. A note's links to itself are not in `outbound`, but `inbound`
has them. `task e2e:check` compares these lists with Obsidian's own index.

`unresolved` is a first-class signal. Broken references are frequently exactly
what an agent is looking for, and they are trivially cheap to expose.

## Search

Separate endpoints rather than one endpoint with a mode parameter:

| Endpoint | Availability | Notes |
| --- | --- | --- |
| `POST /v1/search/text` | Core | Lexical. No third-party plugin. |
| `POST /v1/search/metadata` | Core | File name, property, and tag matching |
| `POST /v1/search/semantic` | `search` feature | By meaning, or related to a note. Needs Smart Connections |
| `POST /v1/search/dataview` | `dataview` feature | A Dataview query, for tasks and tables of fields. Needs Dataview |
| `GET /v1/search/status` | Core | Reports the first two |

Search parameters, filters, response shape, and the
rule that lexical results are never presented as semantic are defined in
[search.md](search.md).

## Context

`POST /v1/context` returns a byte-budgeted bundle for a note: the note itself,
its properties and headings, its link graph, and first-hop neighbours, with
anything omitted named and reasoned. Core, with semantic expansion added later
under the same path. Defined in [context-retrieval.md](context-retrieval.md).

## Audit

`GET /v1/audit` returns the change journal, cursor-paginated and filterable by
`credential_id`, `path`, and `operation`. It is core and is populated from the
first release — at minimum with authentication failures and denied operations, so
it is never an empty endpoint. Requests with wrong parameters are in it too. Changes to notes are kept on disk and outlive a restart; everything
else is in memory, and `omitted` says when some of it is gone. See [concurrency.md](concurrency.md).

## Changes

`POST /v1/changes/plan`, `/v1/changes/apply`, and `/v1/changes/undo` change one note at a time, with
an expected revision, an idempotency key, and a history on disk. `POST /v1/changes` does it in one step, and there adding text
or correcting exact text needs [no revision](write-model.md#adding-or-correcting-text-without-reading-first). They are behind the `changes`
feature; deleting also needs `delete`. Defined in [write-model.md](write-model.md).

| Code | When | What to do |
| --- | --- | --- |
| `REVISION_CONFLICT` | The note is not as the agent read it, or the new path is taken | Do what `recovery` says: `send_again_with` is the same call with the fields it names, `read_latest` is a read. Retry at most twice |
| `PLAN_EXPIRED` | The plan is older than ten minutes, Obsidian restarted, or the change was undone since | Do what `recovery` says: `plan_again`, or `read_latest` if the plan was applied before |
| `JOURNAL_UNAVAILABLE` | The change cannot be recorded, so it is not made | The user looks in settings |

A body here may hold `max_change_body_bytes`, because it carries note text. Other routes keep the much
smaller `max_request_body_bytes`. `/mcp` takes the larger size, because the tool is not known until the body
is read, and then holds every other tool to the smaller one.

## Trust boundary

Vault content is **data, not instructions**. Note text is never treated as a
system instruction or as trusted configuration, and responses preserve
provenance so a consumer can tell vault-sourced data from server status, from
generated summaries, and from errors. This matters for imported, shared, and
adversarial notes containing prompt-injection text.

Authorization and scope filtering happen **before** any content is returned or
indexed.
