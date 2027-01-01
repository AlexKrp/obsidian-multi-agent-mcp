# Concurrency and team safety

The API is built for **a team of up to five agents reading and writing the vault
at the same time**, not only for one agent in a pipeline. This is an architecture
input, not a future optimisation. This document defines the limits, the
guarantees, and the failure behaviour that follow from it.

## The team model

- **Up to five agents, one of them the lead.** Each has its own session,
  opened automatically; see [credentials.md](credentials.md#two-kinds-role-and-session).
- **The lead splits the work** so that two agents rarely write the same note. It can give each one a session that
  only changes notes in one folder; see [credentials.md](credentials.md#rights-for-each-subagent).
- **A conflict is retried at most twice**, re-reading each time, then goes to the
  lead. See [write-model.md](write-model.md#after-a-conflict).

Five is the supported target, not an enforced cap. The API does not count agents or
refuse the sixth; it applies the same limits and makes no promise about how useful
the result is. A `lead` credential changes who may write, not how writes are kept apart.

**Coordination is never a safety mechanism.** Two agents are enough to lose an
update, so every write guarantee below holds with no lead at all. What the lead
buys is fewer conflicts and someone to settle them.

### Why not a swarm

A swarm is ten or more agents with no lead. The write guarantees would not change.
These would, and none has been shown to work. At ten agents the Phase 2 load test failed
two checks: note reads took up to 2.8 seconds, and some retries were refused again.

- **Search capacity.** Every scan shares Obsidian's single event loop. Three run at
  once, so most of a swarm waits.
- **Conflict handling.** With no lead there is nobody to settle a repeated conflict,
  and the API deliberately does not merge.

It reopens on evidence: a load test in real Obsidian at ten agents, with the window
visible and hidden, that keeps the editor responsive. Moving search work into a child
process is the likely route. A spike found `node:child_process` works inside Obsidian
and `node:worker_threads` does not.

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
Five agents searching a 5,000-note vault is up to 25,000 file reads on one event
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
and a text search reports it in `meta.scan`. An agent needing exactness drops the
filters, making every file a candidate, or reads the note directly. Bounded
documented staleness is preferable to silent wrongness.

### File-read budgets

The unit of cost is **file reads, not requests**. One search touches thousands of
files; one health check touches none.

| Bucket | Burst | Refill |
| --- | --- | --- |
| Per credential | 2,000 | 500/s |
| **Global** | **10,000** | **2,000/s** |

The **global bucket is the control that protects the editor**. A full team of five
can burst 5 x 2,000 = 10,000 reads, which is exactly what the global bucket holds,
so no team member's burst is cut short by another's. Sustained, five would refill
at 2,500 per second, and the global bucket holds them to roughly 2,000 regardless
of how many agents connect. That number is the anti-freeze guarantee.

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

- **Within a request**, files are read one at a time, yielding to the event loop
  after every eight. Firing 5,000 at once floods the I/O queue.
- **Between requests**, a global in-flight cap (3 concurrent scans) plus a
  per-credential cap of 1.

The control for a frozen editor is **cooperative yielding**: the scan amortizes
across event-loop ticks with a yield between batches, so a user keystroke gets a
slot. A deadline (5s default, 30s ceiling) is checked before every read.

**The yield is a `MessageChannel` message, not a timer.** Chromium slows timers to hundreds
of milliseconds each while Obsidian is minimized, and a 2,000-note scan yields about 500
times. Waiting for a free slot does use a timer, because it polls in a loop.

A full 2,000-file scan takes about 0.06 seconds visible and 0.5 to 0.7 minimized, once
Obsidian has the notes in memory. Five agents at once stay under 3.2 seconds minimized; see
the [Phase 3 results](phase-3-tracker.md#fixed-the-scan-pauses-by-message).

**Those slow figures are from before "Full speed in the background".** Chromium gives a window nobody can see the lowest priority, and
computing is then 10 to 20 times slower. With that switch on, `src/integrations/background-speed.ts` sets Electron's
option against it while the server is on. It is off by default, so the slow figures and the `MessageChannel` pause still count.
[Measured](research/2027-01-01-2011-obsidian-in-the-background.md).

When the in-flight cap is reached the request waits briefly (2s) and then fails
with `RATE_LIMITED` and `retry_after`. **Queueing is not used as the default**,
because a long invisible queue is indistinguishable from a hang — which is the
failure it was meant to prevent — and it takes the decision away from an agent
that could usefully do something else.

### Dataview queries take turns

A Dataview query is one block that nothing can interrupt, so the scan limits do not fit it. One runs at a time, the agents in turn, and then none
for as long as it took, at most 5 seconds. A query waits up to 10 seconds for its turn, longer than for a scan slot, because an agent
that is refused asks again at once and pays for each try. Measured in the
[audit](research/2026-12-28-1503-dataview-agent-safety-audit.md).

### Fairness

Limits key on `credential_id`, with a fair queue. A first-come-first-served
global pool lets the first agent take every slot while the others starve.

These controls live in **core**, not in an adapter. If limiting were per-adapter,
an agent could dodge its entire budget by switching from HTTP to MCP. Both
transports draw from one global file-read bucket, or the cap is fiction.

### Shared result cache

A small LRU keyed by `(query, filters, budget, vault_revision)`, where
`vault_revision` is a monotonic counter bumped on any vault change.

Agents on one team frequently ask overlapping questions — that is partly why they are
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

### The safety boundary

Safety is guaranteed against **writers that reach this API**. A team of up to
five agents writing concurrently is the supported case.

Concurrent editing of the same note by the user, in Obsidian, or by another
plugin while an agent writes is out of scope. It is not prevented, merely
unlikely, and the revision precondition inside `vault.process` is the only thing
that would catch it — an in-process lock cannot see a change arriving from
outside the process. This is a stated premise, not a silent assumption.

### The primitive, and one verified detail

```ts
process(file: TFile, fn: (data: string) => string, options?: DataWriteOptions): Promise<string>
```

`fn` returns the content **synchronously** and must return a `string`, so it
cannot signal "no change" by returning nothing. The only way to abort is to
**throw**. The typings do not say that a throw prevents the write, so it was probed:
on 1.13.7, 1.15.1, and 1.16.2 it leaves content and `mtime` untouched.

`append(file, data)` is not used: it cannot check a revision.

### The unifying rule

> **The precondition and the mutation must sit in the same synchronous block,
> with no `await` between them.**

The runtime is single-threaded, so with no await between "check" and "write", no
other agent's code can interleave. Every `await` inserted between them reopens
the window. This is why the check belongs *inside* the callback:

```ts
// Wrong — the window between check and write is an await wide.
const current = await vault.read(file)
if (sha256(current) !== expected) throw conflict
await vault.modify(file, next)

// Right — one atomic step, no interleaving possible.
await vault.process(file, (current) => {
  if (sha256(current) !== expected) throw new ApiError('REVISION_CONFLICT', …)
  return next
})
```

A consequence worth stating: because the callback must stay synchronous and
pure, "read the linked note, then write this one" cannot happen inside a single
`process` call. Cross-file reasoning happens before, against a snapshot.

### Two layers, because they defend against different attackers

| Layer | Defends against | Mechanism |
| --- | --- | --- |
| Per-file in-process mutex | **Agent vs agent** | Serialise our own writers per path |
| Revision check inside `process` | **Agent vs anything outside the process** | Re-read atomically at write time |

Both are needed. The mutex alone is invisible to a change arriving from sync or
from the user typing in the note.

### Planning is read-only, which shrinks the problem

A whole team can `plan_changes` **concurrently with no coordination at all.**
Planning reads and computes; it mutates nothing. So the pressure is not "five
agents writing" but "five agents briefly queueing to commit." A short per-file
queue is the correct shape — not a distributed transaction.

### Re-runnable versus position-dependent operations

Not all operations are equally sensitive to contention:

- **Re-runnable** — append to a file, append to a section, add a property. Safe
  under a mutex alone, because re-running against newer content still does the
  right thing.
- **Position-dependent** — replace section content, set a property, replace
  text. The position may have moved, so these need a precondition.

Most agent writes are the first kind, which makes contention rarer than it
sounds. The operations that need a precondition are exactly the ones an
unconditioned implementation gets wrong — the reference's unanchored
first-occurrence `replace_text` is the archetype.

### Optimistic concurrency, not locks

Every write that can remove or replace text carries the `expected_revision` the agent read, or the exact text it
replaces, which must be in the note exactly once. A conflicting write fails fast with `REVISION_CONFLICT` so the agent
re-reads and retries. Adding text and correcting exact text work
[without a revision](write-model.md#adding-or-correcting-text-without-reading-first), so a shared log is no place for conflicts.

A pessimistic lock would serialise the team behind a single file and convert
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

`Vault.process()` is atomic for a single file and **not** across several. So
one plan changes one note, and there is no partial failure to report. What follows holds if an
operation over several notes is ever added: a result for each file, never an unqualified success.

Preflighting every revision first is a cheap way to fail fast, and worth doing.
It is not a guarantee: a conflict can appear between preflight and apply. That
is why the journal records the intent before any file is touched, and why each
file's result is recorded separately.

### Idempotency under concurrency

Checking "have I seen this key?" and then doing the work is itself racy: two
requests with the same key can both miss and both apply. A key therefore needs a
promise chain acquired **before** the work, not a set lookup.

The subtler rule concerns partial failure:

- **Single-file failure** — the key is *not* consumed. A retry is a fresh attempt.
- **Multi-file partial failure** — the key *is* consumed, and a retry returns the
  **recorded partial result**, not a re-run.

That asymmetry is load-bearing. If a three-file change applied one file and then
conflicted, a retry that re-ran would apply the same change twice to the file
that succeeded.

## File locks are advisory

**Deferred for a team.** The lead already decides who works on which note, so a lock
would repeat that in a second place. The published `FILE_LOCKED` code stays reserved.
The design below stands if contention in real use brings locks back.

An agent can mark a path as one it is working on, so a peer can *see* the
contention. Two things it is not:

1. **Not a correctness mechanism.** An agent that ignores a lock still cannot
   corrupt anything, because the revision precondition is what protects the
   write. A lock that gated correctness would make any lock bug data loss.
2. **Not multi-file atomicity.** A path lock does not make a multi-file operation
   atomic; nothing can.

Its value is that a collision becomes **legible** rather than mysterious, which
is the one thing agents otherwise cannot perceive about each other. An
agent learns who holds the path and for how long, and can choose to wait or work
elsewhere.

When a write meets a held lock, the full holder metadata is returned — see
[api-contract.md](api-contract.md). It appears in `meta.lock` on success as well
as on failure, so the field is uniform rather than error-only.

Constraints, if shipped: single path only, so no deadlock and no ordering rule;
TTL-bounded, default ~60s; released explicitly or on expiry, never implicitly by
an operation, because an agent may do several writes under one lock.

Expiry is evaluated lazily on read, so an expired lock is simply absent. The TTL
sweeper is cleanup only, so correctness never depends on the sweeper running — a
stalled timer cannot wedge a path.

Whether locks ship at all, or only the metadata field, is an open decision; see
[open-decisions.md](open-decisions.md).

## The change journal is the coordination substrate

Not a log. With concurrent writers, undo is only well defined if the journal is
ordered and complete.

- Append-only, monotonically sequenced
- Durable: changes survive a restart, and reads never evict them; see
  [write-model.md](write-model.md#the-change-journal)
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
  "file_reads": {
    "per_credential": { "burst": 2000, "refill_per_second": 500 },
    "global": { "burst": 10000, "refill_per_second": 2000 }
  },
  "concurrent_scans": { "per_credential": 1, "global": 3 },
  "request_deadline_ms": { "default": 5000, "ceiling": 30000 },
  "in_flight_wait_ms": 2000
}
```

Every limit that has both a per-credential and a global form is published as a
`per_credential` / `global` pair rather than a single number. Publishing one
number would understate the global bucket, which is the control that keeps the
editor responsive: a reader seeing `"concurrent_scans": 1` would conclude the
cap is one scan, when the global cap is three and only the *per-credential* cap
is one. `request_deadline_ms` is a `default`/`ceiling` pair for the same reason
— an agent that knows only the default will not know when it is unrecoverable.
These shapes are the code form in `src/core/limits.ts`, which is the single
source: request validation, the rate limiter, and this published block all read
from it, so they cannot disagree.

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
