# Context retrieval

`POST /v1/context` returns a byte-budgeted bundle of everything an agent needs
to reason about a note, in one round trip.

The API provides context separately from LLM generation. The plugin is
provider-neutral and must never silently send vault data to a third party.

## Why this exists

The alternative is a client assembling context from several endpoints, which is
three to five round trips per note and grows without bound as the agent follows
links. Two failure modes follow from that:

- **Round-trip cost.** Each request is latency, and each response is context
  window the agent pays for again.
- **Undeclared partiality.** When a client assembles context itself, it stops
  when it hits a limit — and the caller cannot tell what was never fetched. The
  agent reports a partial picture as a complete one.

`/v1/context` moves the assembly server-side, where the budget is enforced and
the omissions are declared.

## Request

```http
POST /v1/context
```

```json
{
  "path": "Projects/Roadmap.md",
  "purpose": "summarize current state and dependencies",
  "include": ["properties", "headings", "links", "neighbours"],
  "max_response_bytes": 50000,
  "max_results": 20
}
```

`purpose` is declared and recorded per read. It does not change retrieval today;
it exists so the reason for a fetch is auditable, and so the bundle can be shaped
differently later without the caller learning a new endpoint.

It is bounded at 512 characters, because it is stored and served back.

**Where it is recorded, precisely.** The read is journalled under a dedicated
`context_served` operation, which is the sixth member of the journal's operation
enum alongside the five write and rejection operations. That is an additive change
to `GET /v1/audit`'s enum — a new value an existing filter never matches — so it
is not a breaking change, and `task contract:check` permits it.

It was worth deciding rather than defaulting, because the alternative was writing
an entry under an existing operation, and every existing member would have been a
false label. A served read is not a `request_rejected` (nothing was refused), not
a `write_planned`, and above all not a `write_applied`. The journal is the
coordination substrate that undo is defined against, and an entry in it that
misdescribes what happened is worse than no entry: it cannot be distinguished from
a real one after the fact.

`include` accepts `content`, `properties`, `headings`, `links`, `neighbours`, and
later `similar`. Everything is opt-in so a caller pays only for what it uses.

## Response

```json
{
  "ok": true,
  "data": {
    "path": "Projects/Roadmap.md",
    "revision": "sha256:9f2c…",
    "properties": { "status": "active", "owner": "gin" },
    "headings": [{ "level": 1, "text": "Goals" }],
    "graph": {
      "outbound": [{ "target": "Projects/Research.md", "link_count": 3 }],
      "inbound": [{ "source": "Index.md", "link_count": 1 }]
    },
    "neighbours": [
      {
        "path": "Projects/Research.md",
        "relation": "outbound",
        "revision": "sha256:1b8a…",
        "excerpt": "…",
        "truncated": false
      }
    ],
    "omitted": [
      { "path": "Projects/Old-Plan.md", "relation": "inbound", "reason": "max_items" }
    ]
  },
  "meta": {
    "request_id": "req_8",
    "api_version": "v1",
    "warnings": ["1 neighbour omitted by max_results"],
    "truncated": true,
    "budget": {
      "requested_bytes": 50000,
      "returned_bytes": 18340,
      "requested_items": 20,
      "returned_items": 3
    }
  }
}
```

## The parts that matter

**`omitted[]` names what was dropped and why.** This is the point of the
endpoint. Without it an agent that finds 6 related notes, includes 3 to stay in
budget, and reports "the project depends on Research and Planning" is
indistinguishable from one that checked everything. With it, the same agent can
say "I found 6, here are 3, and here are the 3 I left out" — and the caller can
decide whether that is good enough. Omission reasons come from the fixed set in
[api-contract.md](api-contract.md).

**The budget is in bytes.** Item counts are a proxy; characters are what fill a
context window. The response reports what it spent, so a caller can self-throttle
instead of discovering limits by hitting them.

**`warnings` is a human-legible mirror of the structured omissions.** The
structured fields are the contract; the warning is a convenience.

## Core, and what arrives later

Context retrieval is **core**. It is built from note content, properties,
headings, links, and backlinks — none of which require a third-party plugin.

Semantic expansion arrives later under the **same path**, as a `similar` entry
in `include` and a `similar` list in the response, gated by the `search` feature
toggle. One endpoint that grows, rather than a new endpoint for agents to
discover.

## Structure and content come from the same revision

Neighbour excerpts and the target note's structure are derived from content read
for this response, not from the eventually-consistent metadata cache. The
snapshot guarantee in [concurrency.md](concurrency.md) applies here as it does to
note reads: an agent must never receive a heading structure from one revision and
content from another, because it will compute an edit against a structure that no
longer matches the text.

## Neighbour selection

`neighbours` are the first hop of the link graph, from both directions, ordered
by relationship strength (`link_count`), then by recency of modification.

Selection is bounded and never recursive. The API does not ingest the vault
transitively, and `depth` is not a caller-controlled parameter in v1.

A neighbour that is out of budget appears in `omitted` with a reason. A neighbour
whose file is unreadable appears with `reason: "not_cached"` rather than being
silently dropped. The 20 strongest are named. When more were left out, one entry for the note itself with
`relation: "neighbours"` stands for the rest, and a warning gives their number.

A link graph that does not fit is absent, and a warning points to `read_note_links`, which has pages.

## Cost and limits

Neighbour expansion is the most expensive operation in the API, because each
neighbour is a file read. It draws on the same file-read budget and in-flight cap
as search — see [concurrency.md](concurrency.md) — and is subject to the same
request deadline, the same cooperative yielding, and the same result cache.

`max_results` and `max_response_bytes` are both accepted, and the response reports both the
requested and the returned values.
