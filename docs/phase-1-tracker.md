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
| `done (unverified)` | Merged, but a claim in it still rests on evidence nobody has gathered |

The last state exists because it is the honest one and it is easy to lose. Code that
has been committed is not thereby correct; two tasks below are correct only as far as
a recorded expectation goes.

## Completed in Phase 0 (repository and scaffold)

Repository contracts, the plugin scaffold, the toggle registry and capability report,
and the documentation rewrite. See [roadmap.md](roadmap.md).

## Phase 1 — core read path

Everything here works with zero third-party plugins.

### Foundations

| # | Task | State | Commit |
| --- | --- | --- | --- |
| T1 | Gate runtime dependencies on being documented, not absent | done | `b134f14` |
| T1b | Allow staging a named path set, so concurrent work stays atomic | done | `37cc0c1` |
| T2 | Add `hono`, `@hono/node-server`, `zod`, `@hono/zod-openapi`, `js-yaml` | done | `102934c` |
| T6 | Caller path policy and content-hash revisions | done | `7897bcd` |
| T8 | Byte and item budgets, opaque cursor, published limits | done | `a46e613` |
| T9 | Per-credential and global file-read budgets, in-flight cap, fair queue | done | `d25abb2` |

### Corrections found by audit

Each of these was a real defect found by reviewing the work above, not a planned
task. They are listed because "what went wrong and why it is now impossible" is part
of the record.

| # | Task | State | Commit |
| --- | --- | --- | --- |
| A1 | `isDesktopOnly` disagreed with three documents; now `true` and gated | done | `0316d9d` |
| A2 | Canonicalise Unicode in the path normal form (NFC, plus U+00A0) | done | `4475426` |
| A3 | Publish paired `per_credential`/`global` limits, not a flat number | done | `d44baca` |
| A4 | Record Obsidian API behaviour; correct the false `.d.ts` authority claim | done | `5d39803` |
| A5 | Document the `no-unsupported-api` hole for symbols with no `@since` | done | `5d39803` |
| A6 | Settle the normalisation form on external evidence | done | `dcd6815` |
| A7 | Delegate the normal form behind a `PathNormaliser` port | done | `21cc604` |
| A8 | Name the probe vault and forbid the live one | done | `3a0b67f` |
| A9 | Assert the swarm refusal scope once, not 9,500 times | done | `043ceb3` |
| A10 | R-003 — refuse a cache entry larger than the whole byte bound | done | this commit |
| A11 | R-001, R-010 — bump the vault revision on vault events; first test of `src/main.ts` | done | this commit |
| A12 | HTTP-001, HTTP-008 — body guard behind the check chain, and unit tests for `body.ts` | done | this commit |
| A13 | HTTP-002 — admission on the six note-read routes | done | this commit |
| A14 | OBS-API-002 — refuse a non-plaintext file before `cachedRead` | done | this commit |
| A15 | OBS-API-001 — test a rooted path on the raw input, before normalisation | done | this commit |
| A16 | R-002 — observe the deadline inside the pre-filter; bound `filters.tags` | done | this commit |
| A17 | R-004 — publish the authentication posture while there is no authenticator | done | this commit |

The eight tasks above are every `HIGH` finding in the three audits. **No audit
reported a `BLOCKER`**, so there was nothing to do before anything else.

All eight are implemented and `task verify` is green.

Three of the eight changed shape while being built, which is why their rows are
not quite the rows that were planned:

| Planned | Shipped | Why |
|---|---|---|
| A13 — six read routes | **five** | `GET /v1/audit` reads the in-memory journal, costs no file reads, and already documents why it declares no 429. Metering it would charge a caller budget for work that costs nothing. |
| A14 — `INVALID_PATH` with a new reason | **`INVALID_ARGUMENT`** | `ErrorBody` has four fields and no `details`, so the reason never crosses the wire and the code is what an agent reads. `INVALID_ARGUMENT` is already in every route's 400, so the refusal added no contract surface at all. |
| A16 — charge the pre-filter | **`stopReason()` only** | The pre-filter reads the metadata cache and no file bytes, and every survivor is charged again by the scan loop. Charging would bill twice for one note. It observes the stop and yields, which is what removes the freeze. |

### The audit findings, in the order they should be fixed

Each row names the finding in the audit that owns it: `docs/audit-hono-http.md`
(`HTTP-`), `docs/audit-obsidian-api.md` (`OBS-API-`), `docs/audit-repository.md`
(`R-`). Effort is S/M/XS in the same sense the audits use.

| # | Task | Effort | Contract surface it moves | Risk |
| --- | --- | --- | --- | --- |
| A10 | One line in `src/core/search/cache.ts`: after the eviction loop, `if (bytes > this.maxBytes) return false;`. A result too big for the cache is a miss, which is already the right answer. One test in `tests/unit/search-cache.test.ts`. | XS | none | none |
| A11 | Register four vault events on `this.runtime.revision.bump()` in `src/main.ts`, through the same `registerEvent` teardown Obsidian already provides. The revision then moves, and the cache prune, the cursor revision check, and R-003's reclaim all start working. Add the first test that imports `src/main.ts`, against the existing `tests/mocks/obsidian.ts`, asserting the counter advances on a vault event. | S | none — `/v1/health` already publishes `vault_revision` as an integer | low; registering a vault event is not the leak surface OBS-API-015 ruled out, because Obsidian tears plugin handlers down with the plugin |
| A12 | Move `guardRequestBody` from `app.use('*')` to per-route composition behind the chain, so transport, auth, scope, and the journal all see a refusal. **Add the `body.ts` unit test in the same change** — HTTP-008 records that the one file bounding every request body has no direct test, and without that test this change could silently uncap the body and reintroduce the reference project's 256 MiB defect. | M | none | **highest of the eight.** The guard's current position is deliberate: it must run before the OpenAPI body parser. If moving it lands on the wrong side of that, the body cap stops bounding anything. The new test is what makes the move safe, so it is not optional |
| A13 | One shared admission helper called by `note`, `structure`, `properties`, `links`, `revision`, and `audit` — the same `admitSearch` shape the two search routes already use, at a read cost rather than a scan cost. Each route adds its refusal to its OpenAPI `responses`, then `task api:spec`. | M | six operations gain refusal responses | low; also the precondition that bounds OBS-API-006, which currently copies the whole link graph per request with nothing metering it |
| A14 | Refuse a file that is not `.md` at the port boundary in `src/integrations/obsidian-vault.ts`, before `cachedRead`, so no caller can bypass it. **Reuse `INVALID_PATH` with a new `details.reason` value** — `docs/api-contract.md` already defines that enum, and `UNSUPPORTED_MEDIA_TYPE` already exists but describes a *request* body, which is not what this is. An enum value is additive, so this is not a breaking change. | M | one enumerated `details.reason` value | low; the behaviour change is that `GET /v1/note?path=x.png` becomes a typed refusal instead of mojibake wearing a 200 |
| A15 | Test `LEADING_SEPARATOR` and `DRIVE_ROOT` against the caller's **raw** string in `analyse()`, before `normalise` runs, instead of against its output. **`tests/unit/paths.test.ts:404` asserts the current behaviour and must change with it** — `['/Projects/Alpha.md', 'Projects/Alpha.md']` is the defect, encoded as a test. This is the same shape as the two tests the tracker already records as asserting the mechanism rather than the invariant. | S | none — the `absolute` reason is already published, it is simply unreachable | medium: a published refusal becomes reachable, so a caller relying on the relocation sees a behavioural change. Note it in the commit |
| A16 | Thread the existing stop reason, charge, and yield into `preFilter` and check them in its loop body; separately give `filters.tags` a `.max()` on the shared filter schema `resultList` wraps. Reuse a published ceiling from `src/core/limits.ts` rather than inventing a number. | M | one request array gains a length bound | medium: tightening a request field may be reported as a breaking change by `task contract:check` against the committed baseline. If it is, that is the tool being right — decide deliberately rather than widening the baseline |
| A17 | The gap is smaller than it looked: `DEFAULT_SETTINGS.restEnabled` is already `false` (`src/types.ts:239`), so the vault is not published unless a user asks. What is missing is that nothing tells them what asking costs. State the posture in `GET /v1/capabilities` and warn in `src/settings.ts` on first enable. The authenticator itself stays Phase 3, where the roadmap already puts it. | XS | capabilities gains an honest auth state | none |

**Why this order** — as executed. A10 and A11 went first because they are one
line and four lines, and A11 is what makes the cache, the cursors, and A10's reclaim
real rather than theoretical. A12 comes before A13 because moving the body guard changes what
runs before admission, and re-deriving that afterwards is more work than getting it
right once. A13 before A16 because admission existing is what makes the
pre-filter's remaining cost bounded rather than merely capped. A14, A15, and A17
are independent of all of it and can land in any order or in parallel.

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
| T3 | Generate the OpenAPI document; `api:spec`, `api:spec:check` | done | `3d80a23` |
| T4 | `task contract:check`: schema coverage, staleness, breaking change, codes, scopes | done | `172c270` |
| T5 | Mock `App` harness, and a lint rule that it is imported | done | `aeb7426` |
| T11a | Vault ports, structural file types, markdown parsing, vault adapter | done | `9f9fead` |
| T11b | Error mapping and the middleware check chain | done | `a9af3af` |
| T12 | `GET /v1/capabilities`, `/v1/health`, `/v1/audit` | done | `d2d1771` |
| T13 | `GET /v1/note`, `/v1/revision`, `/v1/note/structure`, `/v1/note/properties` | done | `37f56a3` |
| T14 | `GET /v1/note/links`, and the wikilink extractor | done | `bd70bf0` |
| T15 | Search services: matcher port, pre-filter, text, metadata, result cache | done | `a2d9eb3` |
| T16 | Context assembly service | done | `3f0755f` |
| T17a | Bind validator and listener lifecycle | done | `77898a8` |
| T15b | Search routes, `/v1/search/status`; no `/semantic` | done | this commit |
| T16b | `POST /v1/context` route | done | this commit |
| T17b | Settings fields, `main.ts` lifecycle, `register()` teardown | done | this commit |
| T18 | Close Phase 1 in the roadmap and the contract table | next | — |

### T15b — no semantic search in v1, and what removing it taught

**Scope change, at the user's direction.** T15b was scoped as "the four search routes" including
a declared-and-gated `POST /v1/search/semantic`. There is no semantic search in v1, so that route
is not built, not declared, and not gated — it simply does not exist. `docs/search.md`,
`docs/api-contract.md`, and `docs/roadmap.md` are corrected to match, and the `search` toggle stays
in the registry with a description that says plainly it has no effect yet.

The reasoning is recorded in `docs/search.md` because it is the reason this is a decision and not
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

**A promised distinction nothing guarded.** `docs/context-retrieval.md` decides in a named section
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
  path — **the path `e78ed01` fixed** — and `tests/contract/context.test.ts` is what keeps it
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
   `docs/concurrency.md` names. Fixed by holding the budget for the duration of one `admit`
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
  "never an empty endpoint" promise in `docs/api-contract.md`.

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
| T19 | Verify empirically that a throwing `vault.process` callback aborts the write | done | this commit — see "The probe answers" |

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
   `docs/context-retrieval.md` calls context retrieval core. The registry now
   declares none. The service had been working around it with a toggle-only check and
   documenting why; it now uses `requireFeature` like every other feature, and a test
   asserts the registry entry itself so the workaround cannot creep back.

### Contract divergences T15b would have hit — settled

Three more were found while reading the code against the documents. The code had
already flagged two of them in comments; all three are now decided in
[open-decisions.md](open-decisions.md#contract) and the documents corrected.

1. **`meta.scan` and `meta.search` had nowhere to live.** `docs/search.md` published
   both in `meta`, but `contentMetaSchema` has no such fields. They are now declared
   as **required** fields of a `SearchMeta` that extends the shared `ContentMeta`,
   rather than added to `ContentMeta` — which would have put a `scan` block in the
   contract for `GET /v1/note`, where no scan ever runs.
2. **`next_cursor` placement.** `src/core/envelope.ts` recorded that
   `docs/search.md` put it in `data` and `api-contract.md` puts it in `meta`, and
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