# Phase 1 delivery tracker

The atomic task breakdown for the core read path, and where each one stands.

This is a **delivery** document, not a specification. The spec lives in the rest of
`docs/`; this answers one question an agent or a maintainer actually asks — *what is
left, what is in flight, and what does the next person need to know before starting.*

It is deliberately not a second source of truth for design. Where a task and a spec
document disagree, the spec document wins and this file is the bug.

## How to read the state column

| State | Meaning |
| --- | --- |
| `done` | Merged, committed, and `task verify` green |
| `next` | Unblocked, ready to start |
| `blocked` | Waiting on something named in the blocker column |

There was a fourth state, `done (unverified)` — merged, but with a claim resting on
evidence nobody had gathered. **It is no longer in use, and nothing below carries it.**
It was introduced for the two tasks whose correctness rested on a probe nobody had run:
whether a throwing `vault.process` callback aborts the write, and whether `normalizePath`
composes to NFC. Both probes have since been run and both answers are recorded as VERIFIED
in [open-decisions.md](open-decisions.md#provisional-and-verified), so neither task is
carrying an expectation any more. The state stays in this legend deliberately: code that
has been committed is not thereby correct, and the next person to merge a claim they
could not test needs a word for it.

## Completed in Phase 0 (repository and scaffold)

Repository contracts, the plugin scaffold, the toggle registry and capability report,
and the documentation rewrite. See [roadmap.md](roadmap.md).

## Phase 1 — core read path

Everything here works with zero third-party plugins.

### Foundations

| # | Task | State | Commit |
| --- | --- | --- | --- |
| T1 | Gate runtime dependencies on being documented, not absent | done | `d7025e6` |
| T1b | Allow staging a named path set, so concurrent work stays atomic | done | `b9bc85b` |
| T2 | Add `hono`, `@hono/node-server`, `zod`, `@hono/zod-openapi`, `js-yaml` | done | `d31a215` |
| T6 | Caller path policy and content-hash revisions | done | `e70c562` |
| T8 | Byte and item budgets, opaque cursor, published limits | done | `3327c24` |
| T9 | Per-credential and global file-read budgets, in-flight cap, fair queue | done | `4faf9a0` |

### Corrections found by audit

Each of these was a real defect found by reviewing the work above, not a planned
task. They are listed because "what went wrong and why it is now impossible" is part
of the record.

| # | Task | State | Commit |
| --- | --- | --- | --- |
| A1 | `isDesktopOnly` disagreed with three documents; now `true` and gated | done | `b13da30` |
| A2 | Canonicalise Unicode in the path normal form (NFC, plus U+00A0) | done | `0de999e` |
| A3 | Publish paired `per_credential`/`global` limits, not a flat number | done | `5583aa2` |
| A4 | Record Obsidian API behaviour; correct the false `.d.ts` authority claim | done | `f118fce` |
| A5 | Document the `no-unsupported-api` hole for symbols with no `@since` | done | `f118fce` |
| A6 | Settle the normalisation form on external evidence | done | `30a874c` |
| A7 | Delegate the normal form behind a `PathNormaliser` port | done | `01afbe4` |
| A8 | Name the probe vault and forbid the live one | done | `f6ca655` |
| A9 | Assert the swarm refusal scope once, not 9,500 times | done | `5862317` |
| A10 | R-003 — refuse a cache entry larger than the whole byte bound | done | `9649ec1` |
| A11 | R-001, R-010 — bump the vault revision on vault events; first test of `src/main.ts` | done | `9649ec1` |
| A12 | HTTP-001, HTTP-008 — body guard behind the check chain, and unit tests for `body.ts` | done | `9649ec1` |
| A13 | HTTP-002 — admission on the six note-read routes | done | `9649ec1` |
| A14 | OBS-API-002 — refuse a non-plaintext file before `cachedRead` | done | `9649ec1` |
| A15 | OBS-API-001 — test a rooted path on the raw input, before normalisation | done | `9649ec1` |
| A16 | R-002 — observe the deadline inside the pre-filter; bound `filters.tags` | done | `9649ec1` |
| A17 | R-004 — publish the authentication posture while there is no authenticator | done | `9649ec1` |
| A18 | R-009, R-012, R-005 — the three wrong answers a caller cannot detect | done | `e66c026` |
| A19 | R-008 — the real omission reason, and the boundary where the history stops | done | `037cb33` |
| A20 | R-006 — charge the assembled response, not each value in isolation | done | `6b27dfb` |
| A21 | HTTP-003 — expose `request_deadline_ms` on the three scan routes | done | `673ad39` |
| A22 | OBS-API-003, OBS-API-004 — register the listener teardown once, before the bind | done | `883c7c3` |
| A23 | R-007 — attribute a scope denial to the denied credential | done | `883c7c3` |
| A24 | HTTP-004 — delete the `Math.random()` request-id override | done | `883c7c3` |
| A25 | HTTP-005 — `Cache-Control: no-store` on success and failure | done | `883c7c3` |
| A26 | R-010 — direct assertions for `src/settings.ts` | done | `883c7c3` |
| A27 | OBS-API-005, R-011, HTTP-009 — delete what nothing reaches | done | `8bc4bd9` |
| A28 | OBS-API-006, OBS-API-007, R-013, R-014, OBS-API-008 — the scale findings | done | `6498ffa` |
| A29 | HTTP-007, OBS-API-010, HTTP-010, OBS-API-009 — the small correctness and prose pass | done | `fae46ca` |
| A30 | HTTP-006 — the TLS seam | blocked | Phase 7 |

### Everything below HIGH — twenty-four tasks, ranked

**The commit column was backfilled after the fact.** Twenty-three rows said `this commit`
long after their work landed, which made the column useless for the one thing it is for —
tracing a row to the change that closed it. The hashes were recovered from `git log` and
checked against each commit's changed files rather than copied from the handoff note, and
every hash in this document now resolves.

Two rows share the finding number `R-010` on purpose, and they are the two halves of one
audit finding: `A11` tested the composition root (`src/main.ts`) in `9649ec1`, and `A26`
tested `src/settings.ts` in `883c7c3`. `R-010` names five untested files, so neither row
closes it alone. `A22` carries `OBS-API-003` and `OBS-API-004` together because they are
the same edit.

Seventeen MEDIUM and nine LOW findings, minus the one already done (`HTTP-008`, whose
`body.ts` tests A12 landed). Twenty-five findings in twenty-four tasks, because
`OBS-API-003` and `OBS-API-004` are the same edit.

**The ranking is not the severity.** Three findings move, and each for a stated
reason:

- **R-012 rises from last to first wave.** It is graded LOW, but it is a published
  budget knob that does nothing: `returned_items` is structurally `0` on four note
  routes while the response carries a full note. That is priority 2 failing, which is
  why it outranks MEDIUMs that waste memory rather than lie.
- **R-007 rises above HTTP-005 and HTTP-004.** It is invisible today, because every
  caller is anonymous and `actor_id` already reads `anonymous`. It becomes a real
  attribution bug the day credentials land, which is exactly when nobody will
  remember it. A finding that is cheap now and expensive later is worth more than one
  that costs the same now.
- **HTTP-006 falls out of the plan entirely.** It asks for a seam in
  `exposurePermitted` for TLS checks nothing performs until Phase 7, and a seam with no
  caller is the "abstraction with one implementation" this repository's own audit
  criticises. It is recorded as blocked, not scheduled; build it when TLS needs it.

  **Corrected from Phase 6.** This row and the sentence above both said Phase 6, which
  `docs/internal/audit-hono-http.md:198` also says; the roadmap puts TLS in **Phase 7 — Release
  hardening**, and `docs/internal/transport.md` says it arrives last, before public release. The
  roadmap decides what gets built next, so the tracker was wrong and is now right. The
  audit is left as written: it is a point-in-time record taken at commit `823b7dd`, and
  editing it would falsify the evidence rather than correct the plan.

**Wave 1 — wrong answers a caller cannot detect.** `A18`.

Three findings, one commit, because all three are the same defect wearing different
clothes: an agent asks, the API answers, and nothing in the answer says the answer is
incomplete or transformed. `R-009` returns frontmatter the caller did not write —
`created: 2024-01-01` leaves as an instant. `R-012` returns a note beside
`returned_items: 0`. `R-005` returns an empty result set with `truncated: false` when a
cursor from a different question is replayed. Start with `R-009`: it is the cheapest
and it returns wrong user data.

**Wave 2 — the budget and the flag that lie.** `A19`, `A20`.

`R-008` makes every audit page report `truncated: true` forever once anything has been
evicted, so an agent learns to ignore the flag. `R-006` never charges the envelope, so
the published byte ceiling under-reports on every response in the direction that costs
tokens.

**`A20` was decided: report the truth, and keep the field name.** Charging the envelope
changes `meta.budget.returned_bytes` on every response — the honest number, and a change an
agent may notice. Renaming it to `returned_item_bytes` was the smaller option and it was
rejected: `returned_bytes` already means "what this cost" everywhere else in the schema, and
a second spelling for the same quantity is the drift this repository keeps paying for. So the
field keeps its name and now measures the whole response, `max_response_bytes` bounds the
payload alone, and `docs/internal/api-contract.md` states in the knob table that the two may disagree
by roughly one envelope. Over-reporting is the survivable error: an agent pacing itself from
a number that is too large throttles early and loses a little budget, while one pacing itself
from a number too small spends the context window it came here to protect.

It is charged once, where the response already exists — `chargeEnvelope` in
`src/core/envelope.ts`, applied inside `successContent()` — rather than at each of the
roughly twenty `omitted(...)` call sites, which a per-site rule would have to get right
twenty times. `meta.omitted` was the unbounded part: `max_results` has no ceiling, so a
caller asking for a hundred thousand of them got a hundred thousand free omission entries.
The measurement loops, because the number being reported is inside the bytes being
measured; `routes/search.ts` builds its own envelope and calls the same function, or the
whole search family would still under-report.

Six assertions of the form `returned_bytes <= max_response_bytes` became
`returned_bytes === bytes`, measured from the response text by the new
`readSuccessWithSize()` fixture — the reported number must equal what was actually sent,
and `<=` would have passed against the old under-reporting. Reverting `envelope.ts` and
`search.ts` fails those 8 tests and passes the rest.

**Wave 3 — the unreachable guarantee, which is now partly mine.** `A21`.

`HTTP-003` found `request_deadline_ms` published with a ceiling no caller can approach.
A16 then made the pre-filter observe `stopReason()` — and `grep` confirms nothing sets
`CheckRequirement.deadlineMs`, so the deadline branch of A16's own fix cannot fire.
Exposing the knob on the three scan routes makes both real. Leaving it unpublished
leaves half of A16 as code that reads as though it works, which is worse than not
having written it.

**Wave 4 — the one-edit fixes, which share three files.** `A22` to `A26`.

`A22` is the Obsidian audit's own observation: registering the listener teardown once
from `onload`, before the first `startListener()`, fixes both `OBS-API-003` (registered
after the await it depends on) and `OBS-API-004` (one callback accumulated per rebind).
`A23` reads `run.identity` in the refusal observer rather than the local that is still
`null` when the chain itself throws. `A24` deletes the `Math.random()` override so
`systemEnvironment`'s `crypto.randomUUID()` applies. `A25` adds `Cache-Control: no-store`
and `X-Content-Type-Options: nosniff`, which is two lines and keeps vault content out
of any client cache. `A26` rides along because the `obsidian` module stub
`tests/unit/main.test.ts` already installs is what a settings-tab test needs.

**Wave 5 — delete before you write.** `A27`.

`OBS-API-005` is not a fix: the 108-line Obsidian search adapter had no importer in
`src/`, `tests/`, `tools/` or `scripts/`, and production composes
`createFallbackMatcher()`. `R-011` collapses three copies of `byteCostOf` onto the one
already exported, deleting about fifteen lines. `HTTP-009` removes or adopts the field
it says does not exist. Net lines removed, and two stale comments repaired — including
the `structureOrEmpty` citation in `prefilter.ts` that appeals to a function nothing
calls.

**Wave 6 — the scale findings, and one of them declined.** `A28`.

`OBS-API-007` materialised an ancestor chain per file: `VaultFolder.parent` was another
projected folder, recursing to the root, so every `fileOf` allocated one object per level
and no caller read any of them — `path` already carries the whole chain. It is now
`parentPath: string | null`, which is a string the caller may not read rather than an
object it did not. The compile-time assertion moved with it: `Unported<TFolder, VaultFolder>`
now admits `'parent'`, because the port names the field differently.

`R-013` was `candidates.find(...)` and then `candidates.indexOf(existing)` — two linear
scans per inbound edge, against a candidate list sized by the *outbound* degree, which no
cap bounds. `outboundStrength` and `inboundStrength` beside it were already maps; the merge
now uses the same shape, and insertion order makes the output identical.

`R-014` shifted a full array on every append. The journal is now keyed on sequence in a
`Map`, so eviction is a `delete` and `query` iterates `.values()` rather than allocating an
intermediate array — the same trick `LruResultCache` and `RateLimiter` already use. The
behaviour is identical either way, which is why `tests/unit/journal.test.ts` gained a test
that fails on the array and passes on the map; reverting `journal.ts` now fails that test and
passes every other one in the file.

`OBS-API-008` wanted a window-scoped timer. The audit spelled it `activeWindow.setTimeout`,
which is not importable from `obsidian` and which this repository's own
`obsidianmd/prefer-window-timers` rejects in favour of `window`; both sites use `window`.
`src/main.ts` supplies it and `src/adapters/http/app.ts` keeps its fallback, because the
default has to answer for a host that composes nothing.

**`OBS-API-006` was declined, and the reason is in the code.** The link graph is deep-copied
per request, which is O(sources x links) for a plain note read. Lazy per-row getters were
built and typecheck clean, and they are wrong here: a row mutated between the snapshot and
the read would reach the response, and
`tests/unit/vault-ports.test.ts` ("is independent of the live resolvedLinks object") is what
says it must not. Priority 1 is that one response cannot show two answers. The exposure is
already bounded by A13's in-flight cap. The `shortcut:` comment on `freezeTable` names the
ceiling and the honest upgrade — a single-row read for the note routes, so only the two walk
routes pay for the graph.

Also deleted: `type ServeFunction` and the `guardRequestBody` import in `app.ts`. Both were
dead after A23 and HTTP-001 moved the code that used them, and both were lint warnings
pointing at a place where a reader would look for a guard that is elsewhere.

**Wave 7 — one real fix and three prose corrections.** `A29`.

`HTTP-007` was not prose after all: `readBounded` decoded each chunk to a string and
the guard re-encoded on the way out, which made the cap describe *wire* bytes while the
validator received up to three times as many (invalid sequences become three-byte
U+FFFD), carried a stale `content-length` onto a differently-sized body, and **accepted
invalid UTF-8 with a 200** — `JSON.parse` succeeds on replacement characters inside a
literal. It now returns `Uint8Array` and decodes once, fatally.

`OBS-API-010` took the free option the audit offered: a folder path is `NOTE_NOT_FOUND`
and now `docs/internal/api-contract.md` says so, with the reason — the only thing to do with a
folder is read a note inside it, so a separate code would not change what an agent does.

`HTTP-010` corrects two comments that reached the right conclusion by the wrong
mechanism. `OBS-API-009` fixes an `AGENTS.md` paragraph still claiming the HTTP adapter
does not exist.

**Where to stop.** Waves 1 through 3 are the ones that matter: they are every finding
in this set that either lies to a caller or leaves a guarantee unfulfilled. Waves 4 to 7
are correctness, hygiene, and prose. If this runs long, stop after wave 3 and record
the rest as open — a tracker row that says `next` is more useful than a half-finished
commit, and the opposite of what the HIGH batch would have shipped.

**What each task must prove.** `task verify` and `task check` both pass, which is
the repository's existing bar and is not restated per task. Beyond that: A12 needs
a body over the limit refused **at the same size as before**, asserted directly
rather than inferred. A15 needs the rooted refusal asserted for both a POSIX
leading separator and a drive root. A14 needs `Attachments/diagram.png` refused
and `Café.md` still read — the last one because the fixture vault has it and a
crude extension check that mishandles Unicode would take it with it.

### Task ledger

T11a also delivered the Obsidian vault adapter, so T11b was narrower than planned:
error mapping and the middleware chain only.

| # | Task | State | Commit |
| --- | --- | --- | --- |
| T3 | Generate the OpenAPI document; `api:spec`, `api:spec:check` | done | `eb23dd2` |
| T4 | `task contract:check`: schema coverage, staleness, breaking change, codes, scopes | done | `6053e9e` |
| T5 | Mock `App` harness, and a lint rule that it is imported | done | `b9497e7` |
| T11a | Vault ports, structural file types, markdown parsing, vault adapter | done | `a36bcf0` |
| T11b | Error mapping and the middleware check chain | done | `2f57906` |
| T12 | `GET /v1/capabilities`, `/v1/health`, `/v1/audit` | done | `6bd056d` |
| T13 | `GET /v1/note`, `/v1/revision`, `/v1/note/structure`, `/v1/note/properties` | done | `d913db4` |
| T14 | `GET /v1/note/links`, and the wikilink extractor | done | `8a850c3` |
| T15 | Search services: matcher port, pre-filter, text, metadata, result cache | done | `111a04f` |
| T16 | Context assembly service | done | `b6f110d` |
| T17a | Bind validator and listener lifecycle | done | `1e938bd` |
| T15b | Search routes, `/v1/search/status`; no `/semantic` | done | `6574041` |
| T16b | `POST /v1/context` route | done | `97e8b17` |
| T17b | Settings fields, `main.ts` lifecycle, `register()` teardown | done | `1963f6c` |
| T18 | Close Phase 1 in the roadmap and the contract table | done | this commit |
| T19 | Verify empirically that a throwing `vault.process` callback aborts the write | done | `d04720d` — see "The probe answers" |

### T18 — closing the phase

Closing Phase 1 is a documentation edit, so it was verified against the code rather than
against the row above it. All twelve Phase 1 routes are present in the generated
`api/openapi.json` — the three core reads plus `revision`, `structure`, `properties` and
`links`, the two searches plus `search/status`, `context`, `capabilities`, `health` and
`audit` — and `?include=` is a declared schema field on the note routes. The journal and
`task contract:check` are both in place.

**Two documents said Phase 1 was unfinished and neither was code.** `docs/internal/roadmap.md`
marked only Phase 0 complete, and `docs/internal/README.md` still read "phase 1 is in progress"
while every task row was `done`. Both now say complete, and the README names the one thing
still open: `F6`, the module-size finding, reported rather than gated.

The roadmap's Phase 1 entry keeps its full item list. The items are what the phase was
specified to deliver, and deleting them because they are done would leave the next reader
unable to tell what "complete" was measured against.

### T15b — no semantic search in v1, and what removing it taught

**Scope change, at the user's direction.** T15b was scoped as "the four search routes" including
a declared-and-gated `POST /v1/search/semantic`. There is no semantic search in v1, so that route
is not built, not declared, and not gated — it simply does not exist. `docs/internal/search.md`,
`docs/internal/api-contract.md`, and `docs/internal/roadmap.md` are corrected to match, and the `search` toggle stays
in the registry with a description that says plainly it has no effect yet.

The reasoning is recorded in `docs/internal/search.md` because it is the reason this is a decision and not
an omission: **a declared-but-unreachable endpoint is a promise the version cannot keep, and it
costs a round trip to learn what `GET /v1/capabilities` could have said outright.** An agent
reading the capability report sees no feature worth enabling and never tries; `OPERATION_NOT_FOUND`
at call time is worse than the endpoint not existing. The contract test asserts the route is
absent from the generated document, so a later draft cannot quietly reintroduce it.

Three findings, all of them corrections to work already done.

**`@hono/zod-openapi` reads the request body before the handler runs.** The first draft of the body
handling read and measured the body inside the route handler, which surfaced as
`TypeError: Invalid state: ReadableStream is locked`. This is not an incidental framework quirk: the
validator buffers the declared body first, so **a body-size cap enforced in a handler bounds
nothing** — the memory is already spent, which is exactly the reference project's 256 MiB defect
with a smaller number attached. The cap had to move to app-level middleware.

**Hono's own `bodyLimit` is not a real cap.** Its source short-circuits on `Content-Length` when
that header is present:

```js
if (headers.has('content-length') && !hasTransferEncoding)
  return parseInt(headers.get('content-length')) > maxSize ? onError(c) : next();
```

`Content-Length` is caller-supplied, so a client that understates it passes the check and the body
is then buffered unbounded. `guardRequestBody` in `src/adapters/http/body.ts` has no such fast
path: it measures the stream with a running total, refuses at the ceiling, and puts the bytes back
on `c.req.raw` so the validator still sees a body. The lying-header test is the control that proves
it, and it fails against `bodyLimit`.

**The breaking-change detector refused every new endpoint.** `task contract:check` reported
`added_required_field` for `SearchTextRequest.query` and `MetadataPropertyCondition.name` — both on
schemas that **did not exist at HEAD**. The check read "absent from the baseline" as "was optional",
so the repository's first genuinely additive change could not pass its own gate. A detector that
refuses every new endpoint is one agents learn to bypass, which is worse than no gate. Fixed to skip
locations the baseline never had, with two tests pinning it: a new endpoint with a required field,
and the same through a `$ref` to a new component.

### Two existing tests asserted the mechanism, not the invariant

`middleware.test.ts` asserted the app registers **no** `ALL` entry, and `openapi.test.ts` asserted
the route table equals the documented operations exactly. Both were standing in for a real
invariant — "every operation is documented" — and both broke the moment the API needed app-level
middleware. They now exclude `ALL` explicitly and say why: `ALL` is Hono's marker for middleware, not
an OpenAPI method, so it can never be described and `auditRouteSchemas` exempts it. The important
part is what did **not** change: a real `app.get(...)` with no schema still fails check 1.

This is the fix `routes/mount.ts` predicted when it first hit the `ALL`-entry problem and declined
to work around by hiding the check chain. The same reasoning applies, and this is that fix.

### T16b — three defects the tests found, and one the tests could not

`POST /v1/context` is registered, contracted, and green. Three of the four problems below were
found by the contract tests rather than by reading, which is the case for writing them first.

**Traversal was not rejected at all.** The handler called `services.pathNormaliser(body.path)`, which
is the injected **NFC** normaliser: it fixes a spelling and enforces nothing. Traversal and
`.obsidian` denial live in `normalizeVaultPath`, so the route accepted `../escape.md` and answered
`404`. The contract test that caught it is the reason this is fixed rather than shipped. This is the
worst of the four — a security boundary that compiled cleanly and did nothing.

**The test harness violated the vault port contract.** `tests/contract/fixtures.ts` rejected a read
of a missing note with a bare `Error` where `src/integrations/obsidian-vault.ts` raises
`ApiError('NOTE_NOT_FOUND')`. A bare `Error` reduces to `INTERNAL_ERROR`, so **every test of a
missing note was asserting the harness's behaviour while production returned 404** — the suite was
less strict than the system, which is the one thing a harness must not be. Fixed in the fixture.

**`FEATURE_DISABLED` is 503, not the 409 this route first declared.** `errors.ts` shares the status
with `TRANSPORT_DISABLED` because the shape is identical and only the remedy's owner differs — the
user flips a toggle either way. Inventing a fourth status for "a feature is off" would have split a
closed mapping on one endpoint. `OPERATION_NOT_FOUND` is 404, matching everywhere else.

**A promised distinction nothing guarded.** `docs/internal/context-retrieval.md` decides in a named section
that a served read is journalled under `context_served` rather than one of the five write and
rejection operations, and the sixth value was added to the published `operation` enum. **No test
asserted any of it.** A probe confirmed the service records the entry correctly, with purpose,
include, and bytes — and the point stands regardless: `/v1/audit` published a filter value that no
test would notice going missing, which is a contract promising a distinction and never making one.
Two tests now cover it, one of which asserts both outcomes land in the same journal and stay
distinguishable by `operation`.

**`advisoryWarnings` was a note-route function wearing a shared name.** The context route called it
and passed `inboundIncomplete: false, unrepresentableProperties: 0`. Those looked like neutral
placeholders and were not:

- **The context assembler already reports the truncated inbound walk itself** — its own omission and
  its own wording in `src/core/context/service.ts`. Passing `false` stated a fact about a
  condition the route never checked, to a function whose only job is not to do that.
- **`unrepresentableProperties: 0` described a narrowing pass context does not perform.** It returns
  `Record<string, unknown>` raw where `GET /v1/note` counts values it could not represent.

So the fix was not to add the two fields to `ContextAssembly` — it was to stop passing facts a route
did not measure. `frontMatterWarnings` moved to a new `src/adapters/http/advisories.ts` and both
routes call it, which keeps the promise `src/core/context/service.ts` makes by returning ids
rather than prose: one renderer per warning, not two to keep in step. The two note-specific
conditions stayed in `note-read.ts`, where they are actually measured; moving them would have made
the new module the place to pass unmeasured facts, which is the defect being fixed.

The guard against a repeat is asserted as an **absence on a note whose frontmatter does warn** — the
first version of that test used a clean note, so the advisory list was empty and it passed while the
fabricated pair was still in the code. Verified by re-injecting the warning: the test fails, and the
message names the sentence that should not be there.

Two smaller decisions worth recording:

- **The chain requirement declares scopes only, not `feature`.** AGENTS.md rule 5 puts feature
  enforcement in the core service layer "so HTTP and MCP cannot disagree", and the assembler already
  calls `requireFeature('context', …)`. Declaring it in the chain too would be a second enforcement
  point free to drift. The consequence is that the toggle refusal happens on the handler's failure
  path — **the path `56a3c56` fixed** — and `tests/contract/context.test.ts` is what keeps it
  working. Verified: removing the reporting line from `errorHandlerFor` fails that test and nothing
  else in the suite.
- **`include: ["similar"]` answers two different codes by condition.** `search` off is
  `FEATURE_DISABLED` (503, "flip this switch"); `search` on is `OPERATION_NOT_FOUND` (404, "this build
  cannot serve that"). `assertServed` runs before the toggle is consulted so the second wins, because
  telling a caller to flip a switch that will not fix it is the worse mistake. It is **not**
  `INVALID_ARGUMENT`: `similar` is in the contract, so a value the contract names is never unknown.

### T17b — what the composition root turned out to involve

Wiring `src/main.ts` was not one file. Three findings, two of them defects that had been
sitting in the tree unreachable.

1. **The build was passing for the wrong reason.** `esbuild.config.mjs` externalised
   `builtinModules`, which lists **bare** names — `'crypto'`, `'net'` — while the sources
   import the `node:`-prefixed spelling. Nothing caught it because nothing reachable from
   `src/main.ts` imported a Node built-in: `main.ts` did not import `app.ts`, so
   `revision.ts` and its `node:crypto` were never in the bundle graph. Composing the app was
   the first change to put one there, and the incomplete list became a build failure. Fixed by
   externalising both spellings. **A gate that only passes because the code it would have
   caught is unreachable is not a gate.**
2. **`RequestGuard.waitForSlot` could wait forever.** Found by a unit test for the new runtime
   module, and it is a real liveness bug rather than a test artefact. `registerWait` documents
   the invariant "a repeated refusal must not extend the deadline", but `tryAcquire` prunes
   expired waiter records *before* `registerWait` runs — so every poll after expiry looked like
   a first refusal and minted a fresh `maxWaitMs` budget, sliding the deadline forward
   indefinitely. An agent that could not get a slot hung instead of receiving `RATE_LIMITED`,
   which is the "a long invisible queue is indistinguishable from a hang" failure
   `docs/internal/concurrency.md` names. Fixed by holding the budget for the duration of one `admit`
   call, with a regression test and a second test proving a later independent wait still gets a
   fresh budget.
3. **`/v1/capabilities` advertised MCP, which does not exist.** `main.ts` answered
   `enabled: () => restEnabled` for *every* transport id, so health and capabilities reported
   `mcp` as enabled on a build with no MCP adapter (Phase 5). Found by **running the API**, not
   by any test — the composition root has no unit coverage by design, so the rule now lives in
   `servedTransports` in `app.ts` where it can be asserted, with tests.

### What the live API answered

Run against `../test-vault/` on Obsidian 1.14.4, driving the plugin's own
`applyTransportSettings` rather than reaching past it.

| Request | Answer |
| --- | --- |
| `GET /v1/capabilities` | 200, `plugin_version: "0.0.0"` — **not** `UNKNOWN_PLUGIN_VERSION` |
| `GET /v1/health` | 200, `vault_revision: 1` — **not** `NO_RUNTIME`'s 0 |
| `GET /v1/note?path=README.md` | 200, revision hash, headings, `links.source: metadata_cache`, budget reported |
| `GET /v1/note?path=Café.md` | 200 — **and the decomposed spelling also returned 200** |
| `?path=../secrets.md` | 400 `INVALID_PATH` |
| `?path=Nope.md` | 404 `NOTE_NOT_FOUND`, recovery `search_vault` |
| `GET /v1/nope` | 404 `OPERATION_NOT_FOUND`, recovery `read_capabilities` |
| First bind attempt, port taken | `PORT_IN_USE` with the full explanatory sentence, rendered in the settings row |

The decomposed-spelling result is the probe's finding working in production. The vault does
**not** normalise a caller's string on read, so `normalizeVaultPath` normalising at the boundary
is the only reason that lookup succeeds — which is what makes `PathNormaliser` a required
argument rather than a defaulted one.

Two things noted and **not** fixed here, because they are not this task's to settle:

- **`/v1/audit` was empty. Fixed — the journal observer could not see handler failures.**
  `GET /v1/note?path=Missing.md` returned 404 and left `journal.length === 0`, contradicting the
  "never an empty endpoint" promise in `docs/internal/api-contract.md`.

  **Root cause: Hono's `compose()` wraps every handler in its own `try`/`catch`** (`hono/dist/compose.js`):

  ```js
  if (handler) try { res = await handler(context, () => dispatch(i + 1)); }
  catch (err) { res = await onError(err, context); isError = true; }
  ```

  A handler's throw is therefore caught one dispatch level *below* the route's middleware, turned
  into a resolved `Response`, and passed to `app.onError`. By the time control returns, the
  middleware's `await next()` has **resolved normally** — the rejection it was waiting for was
  consumed a frame down and never arrives. So the observer fired for chain refusals (thrown before
  `next()`) and for nothing else. No route could produce a journal entry at all.

  **Fix:** the route middleware publishes a `reportHandlerFailure` closure on the context, and
  `errorHandlerFor` calls it. `onError` is the one place that sees both chain refusals and handler
  failures, and the closure keeps per-route attribution — the right `operationId`, `requirement`,
  and resolved `identity` — that a single app-level observer could not have.

  **Diagnosed by probe, not by reading.** Isolating `middlewareFor` proved its `catch` was correct;
  instrumenting `notifyObserver` proved it was never called; instrumenting the middleware proved it
  *did* run. Only then reading `compose.js` gave the answer. Two comments in `middleware.ts`
  disagreed about this, and I read one of them into the wrong conclusion twice before testing.
  That is the failure recorded in AGENTS.md under "Code is the first source of truth".

- **`charge(n)` and `stopReason()` diverge for `n > 1`.** `stopReason()` asks `canContinue`, which
  means "is at least one unit left", while `charge(n)` needs the full `n`. Every caller in this
  repository charges one at a time, so it is harmless today; an adapter that batched charges
  would have to carry its own stop reason. Noted in the runtime test rather than widening a core
  contract to suit a caller that does not exist.
T19's row used to sit here, orphaned after the bullets above and with no table header
above it, so it rendered as a broken fragment. It is now a row in the task table with
T1 to T18.

T15b and T16b share `src/adapters/http/app.ts`, the route-contract table and the
OpenAPI artifact, so they are sequential by necessity. T15b regenerates
`api/openapi.json` once for both.

### Open decisions blocking T15b and T16b — settled

Both are resolved and recorded in
[open-decisions.md](open-decisions.md#contract). Neither was settled silently: each
was decided on the merits, and the reasoning is in the document rather than only in
the diff.

1. **`purpose` had no honest journal operation.** `JOURNAL_OPERATIONS` gained a
   sixth member, `context_served`. A served read is not a `request_rejected` and
   above all not a `write_applied`, and the journal is the substrate `undo` replays —
   an entry there that misdescribes what happened cannot be told apart from a real
   one afterwards. `ChangeJournal` now satisfies the `ContextJournal` port directly,
   and `ContextReadRecord` carries an `actor`, because "who read it" is half of what
   the entry exists to answer. Widening the enum is additive; `contract:check` passes
   and only two enum sites moved in `api/openapi.json`.
   **Residual, recorded as open:** reads share one bounded oldest-first window with
   the writes `undo` depends on. That belongs to Phase 2, with evidence from real
   usage rather than a guess made before any write exists.
2. **`context` declared `dependencies: ['smart-connections']`** while
   `docs/internal/context-retrieval.md` calls context retrieval core. The registry now
   declares none. The service had been working around it with a toggle-only check and
   documenting why; it now uses `requireFeature` like every other feature, and a test
   asserts the registry entry itself so the workaround cannot creep back.

### Contract divergences T15b would have hit — settled

Three more were found while reading the code against the documents. The code had
already flagged two of them in comments; all three are now decided in
[open-decisions.md](open-decisions.md#contract) and the documents corrected.

1. **`meta.scan` and `meta.search` had nowhere to live.** `docs/internal/search.md` published
   both in `meta`, but `contentMetaSchema` has no such fields. They are now declared
   as **required** fields of a `SearchMeta` that extends the shared `ContentMeta`,
   rather than added to `ContentMeta` — which would have put a `scan` block in the
   contract for `GET /v1/note`, where no scan ever runs.
2. **`next_cursor` placement.** `src/core/envelope.ts` recorded that
   `docs/internal/search.md` put it in `data` and `api-contract.md` puts it in `meta`, and
   said the two should be reconciled *before* the search route is written. They now
   are.
3. **`next_cursor: null` versus absent.** `src/types.ts` flagged `search.md`'s example
   as still showing `null`; `ContentMeta` is deliberately absent-never-null. Corrected.

### What the parallel-agent experiment cost

Four agents were run at once on disjoint files. It produced working code, and it also
produced three defects that were not the code's:

- Test failure counts moved between identical runs (6, then 17, then 18) because
  agents were adding test files mid-run, so the suite stopped being a signal.
- One agent reported that sibling routes existed which did not exist, inferring them
  from test failures instead of checking the filesystem.
- One agent reported the cause of a shared failure wrongly; the correct answer came
  from the agent that stashed its own work and compared.

The work was recovered by committing each task separately with `git:stage-paths`,
regenerating the artifact once, and re-verifying the whole tree. **Agents working on
disjoint files still interfere through the shared test run and the shared git index.
Below four tasks, run them sequentially.**

## Probes requiring a real Obsidian

The harness exists (`task e2e:up`, `e2e:down`, `e2e:status`, `e2e:reset`), and its
guard refuses the live vault on three vectors including symlink resolution. Two
questions are answered by running probes, not by reasoning:

| Question | Decides | State |
| --- | --- | --- |
| Does `normalizePath` normalise to NFC, resolve `..`, and convert U+00A0? | Whether `obsidianNormalise` or `nfcNormalise` is the default in `PathNormaliser` | **answered** |
| Does a throwing `vault.process` callback abort the write? | Whether the optimistic write model is sound at all | **answered** |

Both answers are one-shot and must be recorded in
[open-decisions.md](open-decisions.md#provisional-and-verified) when they arrive.
**Both have now arrived** — see below, and the entries are recorded there rather than
only here.

## The probe answers

Run against `../test-vault/` on Obsidian app **1.13.7** (installer 1.12.7), the version
`task e2e:reset` records in `.obsidian/e2e-environment.json`. The vault was reset
afterwards and all 25 probe artifacts removed.

### 1. `normalizePath` — NFC, confirmed; `..`, not resolved

The probe was **behavioural** rather than a direct call to `normalizePath`, which is not
reachable from the CLI eval context. That turned out to be the better question anyway:
what matters is how the vault behaves, not what one function returns.

| Question | Answer |
| --- | --- |
| Is the file index NFC? | Yes. Every listed path is NFC |
| Does a **write** normalise to NFC? | Yes. Creating `A` + U+030A stored U+00C5 — composed, with the combining mark consumed rather than stripped, so it is NFC composition and not diacritic stripping |
| Does a **read** normalise the caller's string? | **No.** `getFileByPath` with a decomposed spelling returns `null` while the composed spelling resolves |
| Is `..` resolved? | **No.** `Notes/../README.md` returns `null`. It is not rejected with an error; it simply does not resolve |
| Is U+00A0 converted? | Yes, on write. A U+00A0 filename stored as U+0020 |
| Is there case folding? | No. `README.MD` returns `null` |

**What this settles.** `nfcNormalise` is confirmed correct as the `PathNormaliser`
default, and delegating to `obsidianNormalise` in the plugin is safe because the two
agree. It also **vindicates the port itself**: because a read does *not* normalise the
caller's string, a caller that passed a decomposed path would get a miss. Normalising at
the boundary is what makes the lookup work, so the requirement that `PathNormaliser` be
passed explicitly rather than defaulted is doing real work.

Note the asymmetry, which is the part worth remembering: **Obsidian normalises on write
but not on read.** A path this API accepts can therefore be spelled in a form the vault
would never store, and the port is the only thing standing between that and a silent
miss.

### 2. `vault.process` — the optimistic model is sound

**Yes, a throwing callback aborts the write, and the model as documented is correct.**

| Question | Answer |
| --- | --- |
| Does the throw reach the caller? | Yes, with the original message intact |
| Is the content left intact? | Yes, byte for byte |
| Is there a ghost write? | No. `mtime` unchanged, `size` unchanged |
| Does `process` serialise per file? | **Yes.** Two concurrent calls with synchronous callbacks ran strictly `A:enter, A:exit, B:enter, B:exit` |
| What does the callback receive? | The current content as a `string`, synchronously |
| What if it returns nothing? | Node throws a `TypeError` and content is unchanged. Fails safe, but the error is not ours |

Two further results matter more than the headline:

- **The revision check has zero window.** `process` hands the callback the current
  bytes, so `revisionOf(data) === expected` is evaluated against the same read the write
  is based on. There is no second `vault.read` and therefore no gap to lose. The check
  and the mutation share one atomic block, exactly as `AGENTS.md` requires.
- **Unguarded read-modify-write demonstrably loses updates.** Two agents doing
  `vault.read` then `vault.modify` outside `process` both passed the check and the second
  clobbered the first, final content being the second writer's. This is the reference
  project's defect, reproduced on demand — which is the strongest available argument for
  mandating `process` rather than trusting callers to be careful.

### Three constraints Phase 4 must honour

Not defects, and none of them undermines the model — but all three change how the
create path has to be written, and each was found by probing rather than by reading.

1. **`vault.create` cannot join the atomic block.** The callback must be synchronous and
   `create` is async. The working form is **create an empty file, then `process` it**:
   `process` accepts empty content as valid, so "expected revision = empty" is the
   precondition for a file that did not exist. That is the atomic create.
2. **`vault.create` does not create missing parent folders.** It fails `ENOENT`. A plan
   creating a note in a new folder needs `createFolder` first — a second operation,
   outside the atomic block, and therefore a place a partial create can be observed.
3. **Concurrent creates of the same path both succeed.** Two `create` calls for one path
   both resolved without error, leaving one file containing the second writer's content.
   There is no error to detect, so the create path needs its own existence guard; the
   revision precondition cannot help, because there is no prior revision to check.

A fourth hazard, from the same family: **an unawaited async call inside the callback
still executes.** A `vault.create` fired inside `process` landed on disk afterwards,
outside the atomic block and unobserved. Silent, and exactly the sort of thing that
looks correct until it is not.

## What is deliberately out of scope for Phase 1

Writes are Phase 4, behind the `vault.process` probe. The MCP adapter is Phase 5.
Programmatic credential management is rejected. Governance rules are not the API's
job — a vault-local ruleset is a *consumer*, and the `prepare` seam is Phase 6. No
retrieval index: lexical pre-filtering is sufficient at this scale, and the semantic
endpoint ships declared and gated rather than absent.

## Working rules for this phase

- Every task ends with `task verify` green and one commit. A task that needs two
  commits is two tasks.
- `git add --all` sweeps unrelated work into a commit. Use
  `task git:stage-paths PATHS='…'` whenever the tree holds more than the current task.
- Pure core modules are safe to build in parallel because their files are disjoint.
  Anything touching `src/adapters/http/app.ts` is not.
- Never touch `../vault/`. Probes use `../test-vault/` only, and the harness refuses
  the live vault. See [testing.md](testing.md).