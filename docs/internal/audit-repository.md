# Audit — the whole repository

A whole-repository review of the Phase 1 build: bugs, risk, scale, untested risky
logic, and leanness, in that order. This is the third audit and the first one
whose subject is the repository rather than a single surface.

The two companions are `docs/internal/audit-hono-http.md` (`src/adapters/http/`) and
`docs/internal/audit-obsidian-api.md` (the Obsidian API surface). **This document does not
repeat them.** Where an independent pass here reached a conclusion a companion had
already recorded, the finding is listed under
[Already recorded](#already-recorded-not-restated) with the companion's id and not
argued again. Everything with an `R-` id below is new.

## Scope and method

| | |
|---|---|
| Commit | `823b7dd`; the two companion audits are untracked in that working tree |
| Audited | all 63 files under `src/`, all 22 under `scripts/`, `Taskfile.yml`, `esbuild.config.mjs`, the build and gate configuration, and the 41 test files under `tests/` |
| Load assumed | one person and one Obsidian window, against a design target of ten agent processes on the same loopback port at once, competing with the user's typing for one event loop |
| Method | static reading of every implementation, cross-checked by grep over `src/`, `tests/`, `scripts/`, `tools/` and the generated `api/openapi.json`. No build, no test run, no coverage report. |
| Not audited | third-party plugin internals (Smart Connections, Templater, Dataview), the TLS path, and any Obsidian API correctness — the last is `docs/internal/audit-obsidian-api.md` |

**A note on method, because it bounds every claim here.** Nothing was executed.
Each finding states the mechanism read from source and the request that triggers
it; none states a measured number. Where a magnitude is given — a freeze, a
megabyte, an array length — it is inferred from the algorithm and the vault size
assumed, not observed. The companion audits ran probe apps and read
`node_modules/hono/dist`; this one did not, and the difference is why its
severities are about *reachability and correctness* rather than about framework
behaviour.

**Severity.** `BLOCKER` ships broken or violates a stated security default. `HIGH`
incorrect at runtime or violates a stated invariant. `MEDIUM` correct today,
fragile, or an internal tightening issue. `LOW` clarity, dead code, or a
stale reference. `INFO` a verification note.

---

## Verdict

The engineering where it is load-bearing is genuinely good, and the audit
confirmed it rather than assuming it. Body size is really capped and
`Content-Length` is correctly distrusted. Bind-time host and TLS validation
refuses before `serve` is called. Path traversal and `.obsidian` denies run in the
documented order, with segment-wise prefix comparison. Journal sequencing is
synchronous and gapless under concurrency. Rate-limiter admission checks both
buckets before charging either, with no `await` between. The OpenAPI document is
generated from the route schemas, so the contract cannot drift from the code, and
the gate — Taskfile to contract-output wrapper to split husky hook — is the
cleanest this reviewer has seen in a plugin repository.

What is missing is the wiring that makes the guarantees true. **The vault revision
never bumps** (R-001), and that single fact makes three separate stated
guarantees false at once: the search cache never invalidates, the cursor's
recovery path is dead code, and the cache's byte bound is unbounded in practice.
Five of the fourteen findings here are consequences of it or of the same class of
gap. It is roughly one line to fix.

| Area | Severity | Summary |
|---|---|---|
| Vault revision | HIGH | `bump()` is tested and has no production caller. Cache, cursors, and the byte bound are all downstream of it. R-001 |
| Search pre-filter | HIGH | Runs before admission: unbounded, un-yielded, no deadline, O(vault × tags). R-002 |
| Result cache bound | HIGH | `maxBytes` bounds entry count, not the size of one entry. R-003 |
| Authentication | HIGH | No authenticator is composed. Every caller is anonymous with all 14 scopes. R-004 |
| Cursors | MEDIUM | Not bound to the query that minted them; a mismatch reads as a complete empty answer. R-005 |
| Byte budget | MEDIUM | The envelope is never charged, so the published ceiling under-reports on every response. R-006 |
| Audit attribution | MEDIUM | A scope denial is journalled as `anonymous`, losing the denied credential. R-007 |
| Journal truncation | MEDIUM | `truncated` is a sticky global flag; the omission reason names the wrong cause. R-008 |
| Context frontmatter | MEDIUM | Published raw, so YAML dates silently become instants. R-009 |
| Test coverage | MEDIUM | 1,070 lines of `src/` are loaded by no test, including the composition root. R-010 |
| Leanness | LOW | Three copies of one function, one dead adapter, two O(n²) loops. R-011 to R-014 |

---

## Must fix

### R-001 · HIGH · The vault revision never bumps, so the cache never invalidates and the cursor guarantee is void

**Where.** `src/core/runtime.ts:67` declares `bump(): number`, `src/core/runtime.ts:81`
implements it, and `grep -rn "bump" src/` finds **no production caller**.
`src/main.ts` registers no handler on `vault` or `metadataCache`. The counter is
permanently `1` for the life of the process.

Three guarantees in the code depend on it moving, and all three are currently
false:

1. `src/core/search/cache.ts:281` compares `entry.revision !== vaultRevision`.
   Both sides are always `1`, so `pruneOtherRevisions` never prunes and
   `stats.invalidations` stays `0`. `src/core/search/text.ts:411` and
   `src/core/search/metadata.ts:302` therefore serve a pre-write result for any
   repeated query, filters, and budget — and report `meta.scan.result_cache: "hit"`,
   which makes the wrongness visible and confident at the same time.
   `src/core/search/cache.ts:21-24` names this as "the worst outcome this
   repository has".
2. `src/core/cursor.ts` validates the revision on decode, and its `refetch_first_page`
   recovery can never fire, so a cursor minted against the pre-write result set is
   silently honoured.
3. `src/core/search/cache.ts:239` bounds retained bytes against a revision that
   never changes, so nothing is ever reclaimed except by LRU pressure (R-003).

**Trigger.** `POST /v1/search/text` with `{"query":"roadmap"}`, then the agent
creates `Projects/Roadmap.md`, then repeats the identical request. Identical 200
with the old result set.

**Relation to OBS-API-015.** That finding established there is no
event-registration surface anywhere in `src/`, and recorded it as `INFO` because
no listener-leak surface follows from it. That conclusion is correct and
unchanged: no view, no leaf, no interval needs registering. The consequence this
audit adds is the one that audit did not connect — *the same absence means the
revision counter has no event source either*. Registering a vault event is not
introducing a leak surface; Obsidian tears down plugin event handlers with the
plugin.

**Fix.** In `src/main.ts`, alongside the listener's `this.register` teardown:

```ts
this.registerEvent(this.app.vault.on('modify', () => this.runtime.revision.bump()));
```

Four vault event names (`modify`, `create`, `delete`, `rename`) are enough.
`src/core/runtime.ts:27-36` already argues the conservative direction is correct:
a spurious bump costs a rescan, a missed one costs a wrong answer.

**If it is skipped.** Every cache, cursor, and freshness claim in
[Search](search.md) and [Concurrency](concurrency.md) is documentation rather than
behaviour, and an agent has no way to detect that.

---

### R-002 · HIGH · The tag/property pre-filter runs unbounded, un-yielded and outside the deadline

**Where.** `src/core/search/prefilter.ts:449-505`, called from
`src/core/search/text.ts:470`.

The scan loop that follows has all three controls — a byte `charge()`, a
`yieldToEventLoop()` between candidates, and a `stopReason()` deadline check. The
pre-filter has none of them. It iterates every file in the listing
(`src/core/search/prefilter.ts:449`) and `await structure.getStructure(file.path)`
per candidate (`src/core/search/prefilter.ts:465`) with no charge, no yield and no
deadline check anywhere in the function.

The inner test is `src/core/search/prefilter.ts:503`:
`requested.every((tag) => cached.tags.some((held) => tagSatisfies(tag, held)))`.
`requested` is bounded only by the 16 KB request body cap — `filters.tags` is a
bare `z.array(z.string())` with no length constraint — so roughly 2,000 tags fit.

**Trigger.** `{"query":"a","filters":{"tags":[<2000 tags>]}}` against a 5,000-note
vault: 5,000 sequential awaits, each running a 2,000-element `some()`. The
`request_deadline_ms` the caller set is not observed during this phase, so the one
control that would have bounded it does not apply.

**Fix.** The stop reason, the charge, and the yield are already parameters-shaped
concerns of the scan that owns them. Thread them into `preFilter` and check in the
loop body. Separately, give `filters.tags` a `.max()` in
`src/adapters/http/search-schema.ts` — the schema is the contract, so a published
ceiling there is cheaper than a runtime refusal.

**If it is skipped.** One crafted request freezes the editor's single event loop —
the loop the user is typing in — with no deadline that could stop it. This is the
only finding here with a denial-of-service shape against the host application.

---

### R-003 · HIGH · The result cache byte bound bounds entry count, not the size of one entry

**Where.** `src/core/search/cache.ts:239-243`.

```ts
while (this.entries.size > 0 && this.wouldOverflow(bytes)) {
    this.evictOldest();
}
this.heldBytes += bytes;
```

When `entries.size === 0` the loop never executes, so **any** `bytes` is admitted.
`DEFAULT_RESULT_CACHE_MAX_BYTES` is documented a few lines above as "a real bound
rather than a hope". It is a bound on the sum of entries only when at least one
entry already exists.

What is stored is an entire ranked result set. Text search is bounded by
`max_results`; metadata search is not — `src/core/search/metadata.ts:364` walks
every markdown file from `listMarkdownFiles()` and pushes every match, and
`complete: stoppedAt === null` (`src/core/search/metadata.ts:430`) is true for
anything that did not hit the deadline, which is what makes it eligible to be
cached at all.

**Trigger.** `POST /v1/search/metadata` with `{"max_results":1}` and no property or
tag filter against a 100,000-note vault. `byteCostOf`
(`src/core/search/scan.ts:228`) `JSON.stringify`s the whole set to measure it —
roughly a 15 MB transient string plus a 15 MB `Uint8Array` — and that single entry
is then held, because R-001 means nothing will ever reclaim it.

**Fix.** After the eviction loop, `if (bytes > this.maxBytes) return false;`. A
result too large for the cache is a miss, which is already the correct answer for
it. One line, and it makes the existing comment true.

**If it is skipped.** One query on a large vault holds tens of megabytes of the
user's memory for the process lifetime, with the response reporting a healthy
`result_cache` statistic and nothing indicating a problem.

---

### R-004 · HIGH · No authenticator is composed; every caller is anonymous with every scope

**Where.** `src/adapters/http/middleware.ts:231`
(`identify: () => Promise.resolve(ANONYMOUS_CALLER)`),
`src/adapters/http/middleware.ts:220` (`scopes: Object.freeze([...SCOPES])`),
`src/adapters/http/app.ts:238` (`auth: services.auth ?? anonymousAuthenticator`),
and `src/main.ts:301-351`, which composes `createApp` without an `auth` key.

The bearer token is parsed (`middleware.ts` `bearerTokenOf`), handed to `identify`,
and discarded. The scope check later in the chain is dead code at runtime, because
the anonymous caller always holds the union of every scope.

**Trigger.**

```sh
curl 'http://127.0.0.1:27124/v1/note?path=Secrets/credentials.md'
# no Authorization header → 200, full note content
```

**This is documented, not discovered.** `src/adapters/http/middleware.ts:205-212`
states the Phase 1 posture plainly: there is no credential store, so there is
nothing to authorise against, and no write route is registered. The finding is
recorded because the *risk profile changes shape* at the write boundary, and
because [Security](security.md) and `AGENTS.md` both describe a token that does
not yet exist. It is not an oversight; it is a deferral with a load-bearing
precondition.

**Fix.** Either ship the Phase 3 session token, or — the smaller change and the one
this review would make first — make `restEnabled` default to `false` in
`src/types.ts` and have `GET /v1/capabilities` state the authentication posture
openly rather than implying a boundary. Today enabling the server is one settings
toggle away from publishing the whole vault to every local process.

**If it is skipped.** Nothing changes until a write route lands, and then the same
gap becomes full vault read *and* write with no credential in either direction.

---

## Should fix

### R-005 · MEDIUM · A cursor is not bound to the query, filters, or service that minted it

**Where.** `src/core/cursor.ts:125` builds the payload as
`{"o":<offset>,"r":<revision>}` and nothing else. `decodeCursor` validates charset,
JSON shape, types, safe non-negative integers, and the revision — never the
question. `src/core/search/scan.ts:313` then clamps with
`Math.min(offset, items.length)`, and `src/core/search/scan.ts:338` derives
`more = next < items.length`, which is false after a clamp.
`src/core/envelope.ts:133` sets `truncated` from `omitted` and the cursor, so it
reads `false`.

**Trigger.** Page `/v1/search/text` with `"query":"alpha"`, take `next_cursor` at
offset 20, re-send it with `"query":"zulu"`. If `zulu` matches fewer than 20
files the response is `{results: []}`, `truncated: false`, no cursor — an empty
answer that is indistinguishable from a complete one. A cursor from
`/v1/search/text` is equally valid on `/v1/search/metadata` at the same revision,
silently offsetting a differently-ranked set. A hand-built
`btoa('{"o":9007199254740991,"r":1}')` is a safe non-negative integer and is
accepted, then clamped to the same empty-complete response.

This is not an authorisation hole: every route re-checks scopes, and v1 has no
path-scoped credentials. It is priority 2 failing in the most expensive way.

**Fix.** Add one field to the payload: a hash of the route, the normalised
filters, and the budget. Reject on mismatch with the existing typed error. The
payload is already opaque, so this is additive and breaks no committed cursor
contract, because cursors do not survive a restart anyway.

**If it is skipped.** An agent that trusts `truncated: false` will report an empty
search as a complete one. That is the exact failure `AGENTS.md` names as the
reason priority 2 exists.

---

### R-006 · MEDIUM · `max_response_bytes` is charged against items only and never against the envelope

**Where.** Every `offer` and `takePage` costs `JSON.stringify(item)` in isolation —
`src/adapters/http/routes/note-read.ts:442`, `src/core/search/scan.ts:228`,
`src/core/context/service.ts:1050`. The envelope, `meta.warnings`, `meta.omitted`,
`meta.budget`, `meta.scan` and `meta.next_cursor` are added afterwards by
`src/core/envelope.ts` and `src/adapters/http/routes/search.ts:447-462`, and are
never charged. `src/adapters/http/budget.ts:59` describes the field as "Ceiling on
the bytes this response may carry", and
`src/core/limits.ts:215` publishes `MAX_BYTES_PER_RESPONSE`.

**Trigger.** 20 items totalling 49,900 bytes under `max_response_bytes: 50000`
report `returned_bytes: 49900` while the serialised body is around 56 KB. An agent
pacing itself from `meta.budget.returned_bytes` is over its own budget on every
response, in the direction that costs tokens. `/v1/context` compounds it:
`src/adapters/http/routes/context.ts:444` spreads the full `properties` map into
`data` uncharged, and the route adds prose warnings on top.

**Fix.** Charge the assembled envelope once, at the point the response is built,
rather than at each `offer`. That is a single subtraction in one place instead of a
per-call-site rule every future route has to remember.

**If it is skipped.** The published budget is wrong on 100% of responses by
10–15%, and the error is not visible in any response field.

---

### R-007 · MEDIUM · A scope denial is journalled as `anonymous`, not as the denied credential

**Where.** `src/adapters/http/middleware.ts` — `middlewareFor` holds
`let identity: CallerIdentity | null = null;` and assigns
`identity = caller.identity` **after** `await chain.run(...)` returns.
`authenticateStep` sets `run.identity` and returns; `scopeStep` then throws. The
throw propagates out of `chain.run` before the assignment executes, so the
observer receives `identity: null`, and `actorOf(null, request)` maps it to
`ANONYMOUS_CREDENTIAL_ID` and `tier: 'anonymous'`.

**Trigger.** In Phase 3, a valid `cred_x` token lacking `metadata:read` calls
`GET /v1/audit` → `403 PERMISSION_DENIED`, and the journal row reads
`actor_id: "anonymous"`. Both "which agent was refused" and "revoke this
credential" lose their input. Invisible today only because every caller is
anonymous (R-004).

Note that the closure set at `src/adapters/http/middleware.ts:820` — the one
`errorHandlerFor` uses for handler failures — is correct, because by then the
assignment has run. The two paths disagree.

**Fix.** Read `run.identity` in the observer rather than the local, or move the
assignment into a `finally`. One line either way.

**If it is skipped.** The audit log cannot answer the only question it exists to
answer, and it fails silently — the row is written, just attributed to nobody.

---

### R-008 · MEDIUM · Journal `truncated` is a sticky global flag, and the omission reason names the wrong cause

**Where.** `src/core/journal.ts:294` — `truncated: this.discarded > 0`, where
`discarded` is a process-wide counter of every eviction since load. The `filter` at
`src/core/journal.ts:277` computes the matching set and never consults it.

**Trigger.** Once the journal has evicted anything, every page reports
`truncated: true` forever — including a page filtered to one path whose evicted
entries were never in the result. `src/adapters/http/routes/audit.ts:554` converts
that into `omitted(DISCARDED_LOCATOR, 'max_items')`, which names the caller's item
budget as the cause of a retention eviction. Different fact, different remedy.

**Fix.** Track the sequence below which entries were discarded, and derive
`truncated` per query: true only when a *matching* entry was discarded. Change the
omission reason from `max_items` to a retention reason.

**If it is skipped.** Priority 2 fails in the opposite direction from R-005 — a
complete answer is always reported as partial, so an agent learns to ignore the
flag, and the flag stops carrying information on every page.

---

### R-009 · MEDIUM · `/v1/context` publishes raw frontmatter that the note routes narrow

**Where.** `src/core/context/service.ts:565` calls `offerPart(spent,
parsed.properties)`, `:604` puts the raw map in the bundle, and
`src/adapters/http/routes/context.ts:444` spreads it into `data`. `narrowProperties`
is exported from `src/adapters/http/routes/note-read.ts:578` and called by
`note.ts:234`, `structure.ts:185` and `properties.ts:175` — but never here.

**Trigger.** A note with `created: 2024-01-01` in its frontmatter: `js-yaml` builds
a `Date`, `JSON.stringify` renders `"2024-01-01T00:00:00.000Z"` — an instant the
author never wrote. `!!omap` builds a `Map`, which serialises as `{}`. No
`unrepresentable` count and no warning, because
`src/adapters/http/routes/context.ts:472-474` explicitly declines to report one.

This is the exact silent-coercion defect that the narrowing helper exists to
prevent, and `src/adapters/http/advisories.ts:34-36` documents noticing it on the
other routes and not here.

**Fix.** Call `narrowProperties` at `service.ts:565` and report the
`unrepresentable` count. The helper already exists and is already exported; this
is a call site, not new code.

**If it is skipped.** The route an agent uses to assemble a whole note bundle is
the one route that silently changes the type of a value it returns.

---

### R-010 · MEDIUM · 1,070 lines of `src/` are loaded by no test, including the composition root

**Where.** `src/main.ts` (449 lines), `src/settings.ts` (282),
`src/contract/main.ts` (175), `src/integrations/obsidian-path.ts` (56), and — since
deleted as unreachable — a 108-line Obsidian search adapter. No test imports any of them;
`tests/unit/e2e-harness.test.ts` exercises the shell guard scripts and never the
built plugin.

`src/main.ts` is the only file that wires the app to a real vault, and
`src/main.ts` is called out in `AGENTS.md` as "what makes the read path reachable".
Nothing about it is exercised. Its `applyTransportSettings` stops the listener and
starts a new one, and `startListener` registers a **fresh**
`this.register(() => this.listener?.stop())` on every rebind, so N rebinds leave N
teardown callbacks accumulating. That is OBS-API-004, already recorded — this
finding is the observation that nothing tests it.

Separately, `src/adapters/http/routes/note-read.ts` — the largest file in the
repository at 1,184 lines — is exercised only through HTTP assertions and is never
imported directly.

**Fix.** One test importing `src/main.ts` against the existing
`tests/mocks/obsidian.ts`, asserting that two `applyTransportSettings` calls leave
one teardown registered. The mock harness is already written and unused by this
file, so this is not new infrastructure.

**If it is skipped.** The composition root can be entirely broken with the suite
green, and the file that owns the plugin's lifecycle is the one file nothing
loads.

---

## Nice to have

### R-011 · LOW · Three copies of `byteCostOf`, against a header that claims one

**Where.** `src/core/search/scan.ts:228` (exported),
`src/adapters/http/routes/note-read.ts:442`, `src/core/context/service.ts:1050`.
`src/core/search/scan.ts:14-17` states: "two copies of `byteCostOf` are two ceilings
that can drift."

There are three, and the note routes use their own — which are the routes R-006
and R-009 both need changed. They agree today; nothing enforces that.
**Fix.** Import the exported one into the other two. Deletes roughly 15 lines.
**If it is skipped.** A future change to the byte formula fixes search and silently
misses the note routes.

### R-012 · LOW · `max_results` is inert on all four note routes

**Where.** `offer` in `src/adapters/http/routes/note-read.ts` charges `items: 0`,
while every part of `fitStructure` and the body consume the limit.
`src/adapters/http/routes/note-read.ts:155` defines the field.

`returned_items` is therefore structurally `0` on `/v1/note`, `/v1/note/structure`,
`/v1/note/properties` and `/v1/note/links`. Two comments contradict each other
about whether this coupling was removed; the code matches the one that says it was
not. **Fix.** Either charge what the walk returned, or document the field as
walk-only in the schema. **If it is skipped.** A published budget knob does
nothing, and the response reports `returned_items: 0` next to a full note.

### R-013 · LOW · `scanGraph` is O(n·m) with an unbounded `m`

**Where.** `src/core/context/service.ts:756` (`candidates.find`) and `:763`
(`candidates.indexOf`) inside the loop over `inboundStrength`. The inbound side is
capped at `MAX_NEIGHBOUR_CANDIDATES`; the outbound side at `:720` is not.

A hub note with 5,000 outbound links and 200 inbound sources performs ~10⁶ array
comparisons before a byte is spent. `outboundStrength` at `:718` is already a
`Map`, so the pattern is right there and wrong 40 lines later.
**Fix.** Key the lookup on path, as `:718` does. Roughly five lines.
**If it is skipped.** Slow only on hub notes, and slow silently inside the
assembler.

### R-014 · LOW · Journal eviction is O(n) per append

**Where.** `src/core/journal.ts:250-252` — `this.entries.shift()` in a loop, at a
5,000-entry bound. Each append past capacity shifts the whole array.

`POST /v1/context` journals every served read, so a busy day is thousands of
full-array shifts on the one event loop the user is typing in.
**Fix.** `src/core/search/cache.ts:214` already solves this with delete-then-set on
a `Map`; do the same, or keep a head index. **If it is skipped.** Small
individually, and it is O(n) on the hottest write path in the process.

---

## Already recorded, not restated

These were reached independently during this audit and are **not** new. They are
listed so a reader of this document knows they were considered and where they
live.

| Companion finding | Also true of | Note |
|---|---|---|
| `docs/internal/audit-hono-http.md` HTTP-001 | body guard ahead of the check chain | `src/adapters/http/app.ts:334` tries to journal through `reportHandlerFailure`, which is only set downstream at `middleware.ts:820` — so body-guard refusals are unjournalled. The comment at `app.ts:328-330` asserts the opposite. |
| `docs/internal/audit-hono-http.md` HTTP-002 | no admission on the note-read routes | Six routes, not five: `revision` and `audit` also take none. |
| `docs/internal/audit-hono-http.md` HTTP-004 | `Math.random()` request ids | `src/main.ts:323` overrides the correct `crypto.randomUUID()` at `src/adapters/http/middleware.ts:250`. |
| `docs/internal/audit-hono-http.md` HTTP-003 | `request_deadline_ms` unreachable | Compounds R-002: the pre-filter runs before the scan loop that would have observed it. |
| `docs/internal/audit-obsidian-api.md` OBS-API-006 | whole link graph copied per request | `src/core/vault/ports.ts:225` and `:263`, reached from `src/integrations/obsidian-vault.ts:332`. Unbudgeted and, per HTTP-002, unadmitted. |
| `docs/internal/audit-obsidian-api.md` OBS-API-005 | the Obsidian search adapter unreachable | **Resolved** — the 108 lines had no importer in `src/`, `tests/`, `tools/` or `scripts/`, only doc comments, and are now deleted with every pointer repaired. |

---

## Verified good

Read in the implementation and checked, not assumed. Each is a place a future
change could quietly regress, which is why it is written down.

1. **Request bodies are really capped, and `Content-Length` is distrusted.**
   `src/adapters/http/body.ts` measures the stream with a running total and
   deliberately ignores the caller-supplied header, which Hono's own `bodyLimit`
   trusts. The reference project's 256 MiB `*/*` catch-all is genuinely closed.
2. **Bind-time host and TLS validation is real.** The validator refuses before
   `serve` is called at all, and `TLS_ABSENT` means every non-loopback host is
   refused. A refused bind is a returned `ListenerStatus` and a user-visible
   `Notice`, never a `console.error` — the reference project's failure mode.
3. **Path policy is sound.** Traversal, dotfile, rooted, and empty checks run in
   the documented order, with two rounds of percent-decoding as defence in depth.
   `isWithinPrefix` compares segment-wise, so `Projects/Alpha` cannot match
   `Projects/Alphabet`.
4. **Journal sequencing is gapless under concurrency.** Assign, store, and evict
   happen in one synchronous block with no `await` between them.
5. **Rate-limiter admission is atomic.** Both buckets are checked before either is
   charged, and the in-flight slot is released before a budget refusal rethrows.
6. **No plaintext secret storage exists**, so there is no credential store to
   leak. `grep` for token and key names across `src/settings.ts` returns prose only.
7. **The generated contract cannot drift.** `api/openapi.json` is produced from
   the schemas the routes actually use, and `task contract:check` compares it
   byte-for-byte. This is the strongest structural property in the repository.
8. **No `any` in `src/`.** The single double assertion is a deliberate quarantine
   behind a declared structural interface, not an escape from typing.
9. **`main.js` is gitignored and untracked**, so the 715 KB bundle cannot be
   committed by accident; `task manifest:check` enforces it.

---

## Not checked

- **Nothing was executed.** No build, no `task test`, no coverage report, no probe
  app. Every finding is a static reading with a named triggering request; none is
  a measurement. The two companion audits executed probes, which is why they make
  claims about runtime behaviour this one does not.
- **The write path.** There is none. `grep` for `expected_revision`, `idempot`,
  `VaultWriter` and `vault.process` across `src/` returns zero hits outside
  comments, and `src/core/vault/ports.ts:392` says so outright. The revision
  precondition, the idempotency-key replay, and the nested-heading scope defect
  from the reference project are therefore **unanswerable, not answered**. R-001
  is the closest thing to a write-path finding: the revision is the value a write
  would check against, and it does not move.
- **MCP.** No adapter exists. `servedTransports` deliberately refuses to advertise
  it.
- **TLS.** `TLS_ABSENT` is passed unconditionally and the TLS path is unwritten.
- **`src/contract/audit.ts` (1,230 lines) and the 22 Python and shell scripts.**
  Read where a finding depended on them, not audited for their own defects.
- **Third-party plugin internals** and Obsidian's real `vault.process` semantics.
  No code calls them yet.
- **Load.** Every concurrency finding is a static reading against an assumed vault
  size. Nothing here was measured against a real vault, and OBS-API-006's freeze
  magnitude carries the same caveat.

---

## Suggested order

The first two are the whole of the serious work; the rest is tightening.

| # | Finding | Effort |
|---|---|---|
| 1 | R-001 — register the vault events that bump the revision | S — four lines in `main.ts`, one test |
| 2 | R-003 — refuse an oversized cache entry | XS — one line in `cache.ts` |
| 3 | R-002 — thread the deadline into the pre-filter | M — one parameter, one loop-body check, one schema bound |
| 4 | R-004 — decide the auth posture, and make it visible in capabilities | S to make honest, M to fix properly |
| 5 | R-005 — bind the cursor to the query | S — one payload field, one comparison |
| 6 | R-007, R-008 — attribution and truncation in the journal | S each |
| 7 | R-006, R-009 — charge the envelope; narrow context frontmatter | S each |
| 8 | R-010 — one test for the composition root | S — the mock harness exists |
| 9 | R-011 to R-014 — the four leanness items | XS each |