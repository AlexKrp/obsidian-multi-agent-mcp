# Search

Search is split across three endpoints, all defined in
[api-contract.md](api-contract.md).

| Endpoint | Availability | Provider |
| --- | --- | --- |
| `POST /v1/search/text` | Core | `obsidian-core` |
| `POST /v1/search/metadata` | Core | `obsidian-core` |
| `POST /v1/search/semantic` | `search` feature toggle | `smart-connections` |
| `GET  /v1/search/status` | Core | reports all of the above |

## Why separate endpoints

An earlier draft specified one `POST /v1/search` with a `mode` parameter whose
default was `semantic`. That is a trap: the default is the one that is usually
unavailable, so the most common call fails, and a single `mode` enum conflates
two unrelated axes — retrieval strategy and filtering style.

Splitting by path makes the guarantee structural instead of conventional. An
agent cannot request semantic search and silently receive lexical results,
because those are different URLs. The caller who wants lexical search says so in
the path.

## The rule

**Lexical results are never presented as semantic results.** Every search
response states which mode was requested, which was used, which provider produced
it, whether the index is stale, whether results were truncated, and whether a
fallback occurred. If semantic search is requested and unavailable, the request
fails with a typed error. It does not degrade quietly.

## Text search

```http
POST /v1/search/text
```

```json
{
  "query": "release plan",
  "max_items": 20,
  "max_bytes": 50000,
  "filters": {
    "path_prefix": "Projects/",
    "tags": ["project/obsidian"],
    "properties": { "status": "active" },
    "modified_after": "2026-01-01T00:00:00Z"
  }
}
```

### This is the expensive path

Obsidian has **no `Vault.search()` method**. `prepareSimpleSearch` is a pure
function applied to a string, so a lexical search must obtain the text of every
candidate file. A search is a bulk read.

Ten agents searching a 5,000-note vault is up to 50,000 file reads on the single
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
  "max_items": 50
}
```

Serves the structured case — "every note where `status` is `active`" — without a
text query. Also core, and served entirely from the metadata cache, so it costs
no file reads and is cheap under a swarm.

Returns identities and matching properties rather than note bodies, so a caller
can page a large result set cheaply and then read only what it needs.

## Semantic search

```http
POST /v1/search/semantic
```

Gated by the `search` feature toggle, which is **off by default** and requires
Smart Connections. When the toggle is off the endpoint returns
`FEATURE_DISABLED` naming the toggle; when the toggle is on but the plugin is
missing or still indexing, it returns `INTEGRATION_UNAVAILABLE` with the reason.

Integration detail is in [integrations.md](integrations.md).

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

All three endpoints accept `max_items` and `max_bytes` and report what they
spent. **Bytes are the honest unit** — item counts are a proxy, characters are
what fill a context window. Anything dropped is named in `meta.omitted` with a
reason, so a caller can request the remainder.

Defaults and ceilings are published in `GET /v1/capabilities` under `limits`.

## Index freshness

Semantic index state is part of the contract, reported by
`GET /v1/search/status`:

```json
{
  "semantic_search": {
    "status": "indexing",
    "vault_revision": "vault_20",
    "index_revision": "index_19",
    "pending_changes": 14,
    "last_indexed_at": "2026-09-26T13:58:02Z",
    "stale": true
  }
}
```

A caller can then wait, continue with a warning, request an explicit fallback, or
report that its results are stale. The API does not decide for it.

## Result caching

Search results are cached in a small LRU keyed on
`(query, filters, budget, vault_revision)`, where `vault_revision` is a monotonic
counter bumped on any vault change. Cache hits skip the scan entirely, reported
as `meta.scan.result_cache: "hit"`.

Swarm agents frequently ask overlapping questions, so a shared cache converts
duplicate scans into one. Invalidation is wholesale on any revision change;
per-path invalidation is finer but not worth the complexity yet.

## Rate behaviour

Cost is measured in **file reads**, not requests. Budgets, the global circuit
breaker, and the difference between rejecting at admission and truncating
mid-scan are all defined in [concurrency.md](concurrency.md). A scan that runs
out of budget mid-flight returns a partial result with `truncated: true` and an
omission reason of `rate_limit`, rather than discarding the work with an error.
