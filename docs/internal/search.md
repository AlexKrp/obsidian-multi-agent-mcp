# Search

Search is split across five endpoints, all defined in
[api-contract.md](api-contract.md).

| Endpoint | Availability | Provider |
| --- | --- | --- |
| `POST /v1/search/text` | Core | `obsidian-core` |
| `POST /v1/search/metadata` | Core | `obsidian-core` |
| `POST /v1/search/semantic` | `search` feature | `smart-connections` |
| `POST /v1/search/dataview` | `dataview` feature | `dataview` |
| `GET  /v1/search/status` | Core | reports the first two |

The first two need no plugin, no toggle, and no index. Searching this vault is core.

## Semantic search

```json
{ "query": "what to do when the website is unreachable", "path_prefix": "Ops", "max_results": 10 }
```

Send `query`, or `related_to` with the path of a note to find the notes closest to it, linked or not.

- **The index is the Smart Connections plugin's.** This plugin only asks it. Its default model runs on the
  computer. If the user set an online model there, the query goes to that service.
- **The first search can take some seconds.** Since 4.7.3, Smart Connections loads its index only when somebody asks for it. The first search does,
  and waits up to 15 seconds.
- **One result for each note**, with its closest section: `heading`, `snippet`, and `offset`, which `read_note`
  takes as `content_from`.
- **There is always a closest note**, even when none fits. `score` gives an order, not a yes or no.
- **`stale: true`** means the note changed after it was indexed. The score is for the older text, so no section
  is shown.
- **`meta.scan.unindexed`** counts the notes the index does not have: new, very short (under 200
  characters by default), or excluded in Smart Connections. A warning says so too.
- **It never falls back to words.** Without the plugin, or while its index loads, it answers
  `INTEGRATION_UNAVAILABLE`, marked retryable.
- **A `related_to` note that the index does not have** gets the same code, but not retryable, with the action `search_with_query`: it may
  never be indexed, so the agent sends `query` with what the note is about.
- There are no pages. `max_results` is at most 50.

## Dataview queries

```json
{ "query": "TASK FROM \"Projects\" WHERE !completed AND due AND due <= date(today) SORT due", "max_results": 50 }
```

The agent writes the query, and the user's Dataview plugin runs it. It adds what the other searches lack: tasks, inline fields,
comparisons, sorting, and totals. Tested with Dataview 0.5.68.

- **One shape for all types.** `columns` and `rows`. The first column is `note`, or `group` after `GROUP BY`, also with
  `WITHOUT ID`. A `TASK` gives `note`, `heading`, `task`, `completed`, with groups written out in order.
- **Values are plain JSON.** A note or link is its path, a date or duration ISO 8601, a task inside a table its text. What has no
  JSON form is null. No other field of a task is sent: whole, 100 tasks of one note are 12 MB.
- **`task` is the first line of the task in the note**, so `replace_text` can find it. It does not match when there are unusual
  spaces around the box, and not only once when the same line is there twice.
- **The lines of a task below its first one are in `more`**, a column that is there only when a returned task has some. They have no
  indent and end with `…` after 200 characters, because a long note under each task would fill the answer.
- **`FROM` is required**, because a query over the whole vault can hold Obsidian for 0.4 seconds with 10,000 tasks. It
  can still name the whole vault: what decides is the number of tasks.
- **Refused:** `csv(`, `CALENDAR`, and the functions that take a pattern (`regextest`, `regexmatch`, `regexreplace`, `split`). Why, and what
  stays open, is in [security.md](security.md#dataview-queries).
- **It sees what was just written.** Dataview reads a changed note a few milliseconds later, so a query first waits for it, at most
  220 ms. After that it answers, with the number of notes in `meta.index.behind` and a warning. Only very long notes take that long, and
  a query does not wait for the same change twice, or at all when more than 50 notes are missing.
- **While Dataview reads the vault for the first time**, the answer is `INTEGRATION_UNAVAILABLE`, marked retryable. Its own flag for that,
  `index.initialized`, stays false until a restart when one single read failed, such as a note that a sync changed meanwhile. So the flag
  alone refuses nothing: once the same notes have been missing for 5 seconds, a query is answered, with the warning.
- **One query at a time, the agents in turn, then a rest as long as the query took.** So Obsidian is free half of the time, however many ask.
  A query waits up to 10 seconds for its turn, without a slot of the other searches, and then answers `RATE_LIMITED`. It waits
  because an agent cannot: see the [audit](research/2026-12-28-1503-dataview-agent-safety-audit.md).
- **It says why there are no rows**, if it can: a name after `FROM` that no note or folder has, or a first row that is larger than the answer may be.
- **There are no pages.** With more rows than `max_results`, at most 200, or more than fits, the answer stops there, `truncated` is
  true, and `omitted` names the first row left out.
- **Dataview does not say everything.** A row whose calculation fails is left out, and Dataview does not count those. A missing field is
  smaller than any value. A task without a field shows the one of its note.
- An error says the line and column, or the step that failed, never in Dataview's words, because those can quote a note.

## Why separate endpoints

An earlier draft specified one `POST /v1/search` with a `mode` parameter whose
default was `semantic`. That is a trap: the default is the one that is usually
unavailable, so the most common call fails, and a single `mode` enum conflates
two unrelated axes — retrieval strategy and filtering style.

Splitting by path makes the guarantee structural instead of conventional. The
caller who wants a lexical search says so in the path, and a mode this version
cannot serve is not offered at all rather than offered and refused. It also keeps
working when a third mode arrives: adding a path is additive to the contract,
whereas adding a `mode` member would change what an existing URL means.

## The rule

**Lexical results are never presented as semantic results.** Every search
response states which mode was requested, which was used, which provider produced
it, whether results were truncated, and whether a fallback occurred. Both sets are
closed enums, so a caller switches on them rather than parsing prose. The semantic endpoint has a schema of its
own for this, so a word search cannot be labelled as semantic, nor the other way round.

## Text search

```http
POST /v1/search/text
```

```json
{
  "query": "release plan",
  "max_results": 20,
  "max_response_bytes": 50000,
  "filters": {
    "path_prefix": "Projects/",
    "tags": ["project/obsidian"],
    "properties": { "status": "active" },
    "modified_after": "2026-01-01T00:00:00Z"
  }
}
```

### A search that stopped early

A search stops at the read budget, at the deadline, or after 2,000 files. It then sets
`meta.scan.resume_at`, the first path it did not judge. Notes are read in path order, so nothing
before that path is missing. To search the rest, wait `meta.scan.retry_after_ms` if it is there and send
the same request with that path as `resume_at`, until `resume_at` is absent. Each part is ranked on
its own. `next_cursor` is something else: it pages through the matches of one part.

`meta.scan.files_matched` counts the matches on every page together, and is a lower bound while
`resume_at` is present.

**Phrases.** Words in double quotes must stand together, in that order: `"no scores"`. Any spaces and line breaks between
them count as one space, because many notes are wrapped. The first quote has to start a word, and a quote without a partner
is an ordinary character. Like a word, a phrase may begin and end inside longer words.

**Snippets** are cut around the longest word or phrase found, in the text below the properties when it is there.

### This is the expensive path

Obsidian has **no `Vault.search()` method**. `prepareSimpleSearch` is a pure
function applied to a string, so a lexical search must obtain the text of every
candidate file. A search is a bulk read.

Five agents searching a 5,000-note vault is up to 25,000 file reads on the single
event loop the user is typing on. Every control in [concurrency.md](concurrency.md)
exists because of this.

`filters` are applied against the in-memory metadata cache **before any file is
read**, so a narrowing filter can reduce 5,000 candidates to a few dozen at no
I/O cost. The response reports what the pre-filter matched in `meta.scan`.

The pre-filter is cache-backed and can miss a file whose properties changed
moments ago. This is a bounded, declared staleness, reported in `meta.scan` as `pre_filter_stale`. A
caller needing exactness drops the filters or reads the note directly.

## Metadata search

```http
POST /v1/search/metadata
```

```json
{
  "name": "release plan",
  "property": { "name": "status", "equals": "active" },
  "tags": ["project/obsidian"],
  "path_prefix": "Projects/",
  "max_results": 50
}
```

Serves the structured case — "every note where `status` is `active`" — without a
text query. Also core, and served entirely from the metadata cache, so it costs
no file reads and is cheap for a whole team. A property changed a moment ago can be missed, always, so no field says so.
`meta.scan.unindexed` counts the notes Obsidian has not indexed at all.

`name` is part of the file name, without the folder and `.md`. Letter case and accents do not count, as in text search. It comes
from the list of files, so a note that is not indexed yet is found too, unless tags or a property are asked for as well. An empty
name is refused; leaving it out lists every note. `NOTE_NOT_FOUND` points here with the name of the missing note, so a note that
was moved is found in one call.

An accent in the name of a property can be stored in two ways that look the same. Both are found, here and in the filter of text search, and the value
comes back under the name that was sent. If a note has both, the exact one counts. Letter case does count.

A property is compared as Obsidian indexed it. A hash without quotes such as `85310e5` is a number there, 8531000000, so it is
not found as text, while reading the note gives the text.

Returns identities and matching properties rather than note bodies, so a caller
can page a large result set cheaply and then read only what it needs.

## Response

```json
{
  "ok": true,
  "data": {
    "results": [
      {
        "path": "Projects/Obsidian/Release Plan.md",
        "title": "Release Plan",
        "score": 0.91,
        "snippet": "The next release focuses on API stability…",
        "headings": ["Goals", "Release Plan"],
        "properties": { "status": "active" },
        "updated_at": "2026-09-25T10:30:00Z",
        "revision": "sha256:abc123"
      }
    ]
  },
  "meta": {
    "request_id": "req_5",
    "api_version": "v1",
    "warnings": [],
    "truncated": false,
    "returned_bytes": 412,
    "budget": {
      "requested_bytes": 50000,
      "returned_bytes": 412,
      "requested_items": 20,
      "returned_items": 1
    },
    "omitted": [],
    "search": {
      "requested_mode": "text",
      "used_mode": "text",
      "provider": "obsidian-core",
      "index_revision": null,
      "degraded": false
    },
    "scan": {
      "files_considered": 5000,
      "files_read": 187,
      "files_matched": 1,
      "pre_filter": "properties.status=active",
      "elapsed_ms": 143,
      "result_cache": "miss"
    }
  }
}
```

`provider: "obsidian-core"` with `index_revision: null` states plainly that no
index was involved. That is how a caller distinguishes a fast lexical answer
from a semantic one without reading prose.

`meta.scan` lets a caller reason about coverage and cost, and see whether a
result was cached.

### Where the cursor lives, and why this section used to be wrong

An earlier draft of this file showed `"next_cursor": null` inside `data`. Both
halves of that were wrong, and both are corrected above:

- **It is in `meta`, not `data`.** [api-contract.md](api-contract.md) defines the
  envelope, and it puts the cursor in `meta`. One envelope parsed the same way
  everywhere is worth more than a per-endpoint convenience.
- **It is absent when there is no next page, never `null`.** An absent key and an
  explicit `null` both mean "no more pages", so the null form spends about twenty
  bytes per response to say nothing. It is also weaker for a client: `meta.next_cursor`
  absent means the value is a real cursor if it is there at all.

### `meta.search` and `meta.scan` are required, and are not in the shared envelope

`meta.search` and `meta.scan` are declared **on the search responses**, as required
fields, rather than added to the shared `ContentMeta`.

That is a deliberate choice over both alternatives. Adding them to `ContentMeta`
would put a `scan` block in the contract for every content-bearing response,
including `GET /v1/note`, where no scan ever runs — and `src/types.ts` records the
reason that is wrong: "a field that can never vary is not information; it teaches
an agent to read it without checking whether it was there." Leaving them in `data`
would put provenance about the response inside the payload the caller asked for,
where it competes with the results for the byte budget.

So search responses carry a `SearchMeta` that **extends** the shared content
metadata rather than replacing it: every field of `ContentMeta` is still present
and still required, and the two search-specific blocks sit beside them. One
envelope, still. The uniform part stays uniform, and what is genuinely specific to
search is visible as specific.

`search` is required because `docs/internal/search.md`'s rule — lexical results are never
presented as semantic — cannot be honoured by a caller who is not told which mode
answered. `scan` is required for the same reason the byte budget is: a caller
reasoning about cost needs it on every response, not on the ones that remembered.

## Budgets

Both search endpoints and `GET /v1/search/status` accept `max_results` and
`max_response_bytes` and report what they spent. **Bytes are the honest unit** — item
counts are a proxy, characters are what fill a context window. Anything dropped is
named in `meta.omitted` with a reason, so a caller can request the remainder.

Defaults and ceilings are published in `GET /v1/capabilities` under `limits`,
including `max_request_body_bytes` — the ceiling on a request body, which is
separate from the response ceiling and much smaller, because a body here carries a
query and filters rather than note content. Only `/v1/changes` takes more.

## Index freshness

Word and property search use no semantic index, so their `index_revision` is null. What can be stale there is
Obsidian's metadata cache: behind the filters of a text search, which `meta.scan` reports as `pre_filter_stale`, and behind every
answer of a property search, which does not repeat it.

Smart Connections has no revision for its index either, so freshness is told per result with `stale`, and for the
vault with `meta.scan.unindexed`. `GET /v1/search/status` covers only the two core searches; whether semantic
search can be used is in `GET /v1/capabilities`, under `search`.

## Result caching

Search results are cached in a small LRU keyed on
`(query, filters, budget, vault_revision)`, where `vault_revision` is a monotonic
counter bumped on any vault change. Cache hits skip the scan entirely, reported
as `meta.scan.result_cache: "hit"`.

Agents on one team frequently ask overlapping questions, so a shared cache converts
duplicate scans into one. Invalidation is wholesale on any revision change;
per-path invalidation is finer but not worth the complexity yet.

## Rate behaviour

Cost is measured in **file reads**, not requests. Budgets, the global circuit
breaker, and the difference between rejecting at admission and truncating
mid-scan are all defined in [concurrency.md](concurrency.md). A scan that runs
out of budget mid-flight returns a partial result with `truncated: true` and an
omission reason of `rate_limit`, rather than discarding the work with an error.
