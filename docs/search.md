# Search

Search is split across three endpoints, all defined in
[api-contract.md](api-contract.md).

| Endpoint | Availability | Provider |
| --- | --- | --- |
| `POST /v1/search/text` | Core | `obsidian-core` |
| `POST /v1/search/metadata` | Core | `obsidian-core` |
| `GET  /v1/search/status` | Core | reports the two above |

Both search endpoints need no plugin, no toggle, and no index. Searching this
vault is core.

## There is no semantic search in v1

This is a scope decision, not an unfinished feature, and it is recorded here
because an earlier draft of this document promised otherwise.

v1 ships lexical and metadata search only. An earlier draft also specified
`POST /v1/search/semantic`, declared and gated behind the `search` feature toggle,
on the reasoning that an agent asking for semantic search should be told it was
unavailable rather than infer it from a 404. That route is not in v1.

The reasoning for dropping it: **a declared-but-unreachable endpoint is a promise
this version cannot keep, and it costs a round trip to learn what
`GET /v1/capabilities` could have said outright.** An agent reading the capability
report sees no `search` feature worth enabling and never tries the endpoint.
Listing the capability instead invites a caller to plan around it, and
`OPERATION_NOT_FOUND` at call time is a worse experience than the endpoint not
existing.

The `search` feature toggle remains in the registry so the id and the stored
settings stay stable when the feature arrives, and its description says plainly
that it has no effect in this version. Adding semantic search later is additive: a
new path, a new value in `meta.search`'s closed sets, and the rule below becomes
enforceable rather than aspirational.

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
closed enums, so a caller switches on them rather than parsing prose. In v1 the
only provider is `obsidian-core` and the only modes are `text` and `metadata`,
which makes the rule structural rather than merely stated — there is no code path
that can return a lexical result labelled as anything else.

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
moments ago. This is a bounded, declared staleness, reported in `meta.scan`. A
caller needing exactness drops the filters or reads the note directly.

## Metadata search

```http
POST /v1/search/metadata
```

```json
{
  "property": { "name": "status", "equals": "active" },
  "tags": ["project/obsidian"],
  "path_prefix": "Projects/",
  "max_results": 50
}
```

Serves the structured case — "every note where `status` is `active`" — without a
text query. Also core, and served entirely from the metadata cache, so it costs
no file reads and is cheap for a whole team.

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

`search` is required because `docs/search.md`'s rule — lexical results are never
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

There is no semantic index in v1, so there is no index state to report.
`GET /v1/search/status` publishes the paths and the provider and nothing else:

```json
{
  "ok": true,
  "data": {
    "routes": { "text": "/v1/search/text", "metadata": "/v1/search/metadata" },
    "providers": ["obsidian-core"],
    "rest_enabled": true
  },
  "meta": { "request_id": "req_5", "api_version": "v1", "warnings": [] }
}
```

**An earlier draft published a `semantic_index` block reporting `indexing`, and a
`smart-connections` provider reporting itself unavailable.** Both were removed, and
the reason is worth keeping: they were honest and useless. A status document
listing a capability this version cannot enable invites a caller to plan around
it, and "what a build does not have is not a status, it is an absence." A caller
reading `/v1/capabilities` sees no such feature and never asks.

The two stale fields that *do* remain are the ones that can honestly be stale in
v1: the metadata cache behind the pre-filter, and the filters built on it. Both are
reported per response in `meta.scan` as `pre_filter_stale`, and `meta.search`'s
`index_revision` is `null` on every v1 response because no index was consulted.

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
