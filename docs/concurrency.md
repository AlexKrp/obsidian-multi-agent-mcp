# Concurrency and swarm safety

The API is built for **ten agents reading and writing the vault at the same
time**, not only for one agent in a pipeline. This is an architecture input, not
a future optimisation. This document defines the limits, the guarantees, and the
failure behaviour that follow from it.

## The two failure families

Reads and writes fail differently and are governed separately.

- **Reads** fail by exhausting shared resources: the single JavaScript event loop
  the user is typing on, disk I/O, and memory. The danger is a frozen editor,
  which is user-visible and unattributable.
- **Writes** fail by losing data or by two agents computing conflicting edits
  from the same stale read. The danger is a confidently corrupted note.

## Read costs are wildly uneven

There are three read paths, and treating them as one thing is the mistake.

| Path | Cost | Contention |
| --- | --- | --- |
| `metadataCache.getFileCache()` | In-memory | None |
| `vault.cachedRead()` | Memory, or disk on a cold cache | Low to moderate |
| **Lexical search** | **Reads every candidate file** | **Severe** |

The third row is the whole problem. Obsidian has **no `Vault.search()` method**.
`prepareSimpleSearch` is a pure function applied to a string, so searching
requires obtaining the string: a search is a bulk read wearing a different hat.
Ten agents searching a 5,000-note vault is up to 50,000 file reads on one event
loop.

## Read controls

### Pre-filter before reading anything

The metadata cache is already built and in-memory. Path prefix, tag, frontmatter
property, and modification time can all narrow the candidate set with **zero file
reads**. A query with a path prefix or tag filter might reduce 5,000 candidates
to 30.

This is the single highest-value control and it costs nothing.

**Declared staleness.** The pre-filter is cache-backed, so it can miss a file
whose frontmatter changed moments ago. This is a bounded, documented staleness
and the response reports it in `meta.scan`. An agent needing exactness drops the
filters, making every file a candidate, or reads the note directly. Bounded
documented staleness is preferable to silent wrongness.

### File-read budgets

The unit of cost is **file reads, not requests**. One search touches thousands of
files; one health check touches none.

| Bucket | Burst | Refill |
| --- | --- | --- |
| Per credential | 2,000 | 500/s |
| **Global** | **10,000** | **2,000/s** |

The **global bucket is the control that protects the editor**. Ten agents can
burst at most 10,000 reads collectively, because the global bucket holds 10,000.
Per-credential limits alone would permit 10 x 2,000 = 20,000. Sustained
system-wide cost is capped at roughly 2,000 reads per second regardless of swarm
size. That number is the anti-freeze guarantee.

State is in memory only, keyed by `credential_id`, with LRU eviction. Limits are
not persisted: a rate limit surviving a restart would block the user for no
reason.

**Deliberate overcounting.** A `cachedRead` that hits memory is charged the same
as one that hits disk, because per-file cache state is not cheaply knowable.
Since the global bucket is the freeze protection, overcounting makes the system
more conservative, never less. This is stated rather than left for agents to
discover.

### Accounting happens during work

Cost is deducted as the scan proceeds, not at the end:

```text
for each candidate file:
    if the deadline has passed  -> stop and report
    if the bucket is empty      -> stop and report     <- same mechanism
    deduct one
    read the file
```

One cooperative-abort mechanism with two triggers. A runaway scan is stopped
mid-flight rather than after it has already consumed the budget.

**Admission and in-flight are different signals:**

| Situation | Response |
| --- | --- |
| Bucket empty when the request arrives | `429 RATE_LIMITED` with `retry_after`. No work done. |
| Bucket empties **mid-scan** | Partial result: `truncated: true`, an `omitted` entry with reason `rate_limit`, and `retry_after` in `meta` |

The mid-scan case deliberately does **not** return an error. The agent received
useful work, and discarding it with a 429 would be hostile. It gets a partial
answer, honestly labelled, and a signal to slow down. This is exactly what the
`omitted` list is for.

### Concurrency and yielding

Two independent limits, both required:

- **Within a request**, a small worker pool (8 concurrent reads). Firing 5,000 at
  once floods the I/O queue.
- **Between requests**, a global in-flight cap (3 concurrent scans) plus a
  per-credential cap of 1.

The control for a frozen editor is **cooperative yielding**: the scan amortizes
across event-loop ticks with a yield between batches, so a user keystroke gets a
slot. A deadline (5s default, 30s ceiling) is checked per batch.

When the in-flight cap is reached the request waits briefly (2s) and then fails
with `RATE_LIMITED` and `retry_after`. **Queueing is not used as the default**,
because a long invisible queue is indistinguishable from a hang — which is the
failure it was meant to prevent — and it takes the decision away from an agent
that could usefully do something else.

### Fairness

Limits key on `credential_id`, with a fair queue. A first-come-first-served
global pool lets the first agent take every slot while the other nine starve.

These controls live in **core**, not in an adapter. If limiting were per-adapter,
an agent could dodge its entire budget by switching from HTTP to MCP. Both
transports draw from one global file-read bucket, or the cap is fiction.

### Shared result cache

A small LRU keyed by `(query, filters, budget, vault_revision)`, where
`vault_revision` is a monotonic counter bumped on any vault change.

Swarm agents frequently ask overlapping questions — that is partly why they are
coordinating — so a cache converts duplicate scans into one. Cache hits skip the
scan entirely.

Invalidation is wholesale on any revision change. Per-path invalidation is
finer but is not worth the complexity yet, and correctness beats efficiency here.

## Snapshot consistency

A logical "read a note" is normally two calls: `getFileCache()` then
`cachedRead()`. **These are not atomic.** The file can change between them, so
the returned content and the headings, properties, and links describing it can
come from different versions.

This is not acceptable staleness. An agent that reads a note, derives a section
edit from its headings, and writes it back will corrupt the note — confidently,
because both halves of its input looked internally plausible.

### The rule

**The metadata cache is a search index and a graph store. It is not the source of
truth for content.**

- **Note reads derive structure from the exact bytes being returned.** Headings,
  properties, and links are parsed out of the content just read, so the response
  is self-consistent by construction. It also removes any dependence on an
  eventually-consistent cache for the thing agents will write against.
- **The cache serves pre-filtering and graph queries** — backlinks, tag
  listings — where the whole-vault view is the point and slight staleness is
  acceptable.

### The guarantee, in the contract

> Content and structure in a single response are derived from the same revision
> of the file.

This is the guarantee an agent most needs and least expects to be able to rely
on, so it is stated explicitly rather than left as an implementation detail.

## Write safety

### Optimistic concurrency, not locks

Every write carries an `expected_revision`. A conflicting write fails fast with
`REVISION_CONFLICT` so the agent re-reads and retries.

A pessimistic lock would serialise the swarm behind a single file and convert
contention into timeouts and deadlocks. An agent can reason about a conflict; it
cannot reason about a lock timeout.

**Revisions come from file content**, hashed, never from the metadata cache,
because the cache is eventually consistent and an agent must see its own writes.
A read-your-writes failure is a correctness bug, not a caching nuance.

### Idempotency

Every mutating operation carries an `idempotency_key`. A retried apply never
double-applies. This is what makes a retry after an ambiguous failure safe, which
in turn is what makes optimistic concurrency practical.

### Multi-file operations

`Vault.process()` is atomic for a single file and **not** across several. An
operation touching multiple files is therefore all-or-nothing only if the plan
records a per-file result, and partial failure is reported explicitly with what
succeeded, what did not, and the undo reference for each.

## The change journal is the coordination substrate

Not a log. With concurrent writers, undo is only well defined if the journal is
ordered and complete.

- Append-only, monotonically sequenced
- Records `actor_id` from the credential, plus the untrusted `client_id` and
  `session_id` hints
- Records previous and new revision, result, and an undo reference
- Read through `GET /v1/audit`, cursor-paginated

**Its format is settled before the first write ships.** Retrofitting an ordering
and identity scheme after writes exist is expensive, because existing entries
cannot be backfilled with the sequence and actor data needed to make undo sound.

## Published limits

Agents must be able to see these before they hit them, so they can pace
themselves instead of being cut off. `GET /v1/capabilities` reports them:

```json
"limits": {
  "max_files_per_request": 2000,
  "max_bytes_per_response": 50000,
  "file_reads": { "burst": 2000, "refill_per_second": 500 },
  "concurrent_scans": 1,
  "request_deadline_ms": 5000
}
```

Per response, `meta.scan` reports what the request actually consumed:

```json
"scan": {
  "files_considered": 5000,
  "files_read": 187,
  "pre_filter": "properties.status=active",
  "elapsed_ms": 143,
  "result_cache": "miss"
}
```

An agent that can see itself being throttled can back off voluntarily. That is
the difference between a budget the API enforces and a budget the API merely
punishes.
