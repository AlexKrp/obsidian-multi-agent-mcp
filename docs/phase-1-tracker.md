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
| T15b | Search routes, `/v1/search/status`, declared `/semantic` | next | T15 |
| T16b | `POST /v1/context` route | next | T16 |
| T17b | Settings fields, `main.ts` lifecycle, `register()` teardown | next | T17a |
| T18 | Close Phase 1 in the roadmap and the contract table | next | T15b, T16b, T17b |
| T19 | Verify empirically that a throwing `vault.process` callback aborts the write | blocked | needs a probe run against the test vault |

T15b and T16b share `src/adapters/http/app.ts`, the route-contract table and the
OpenAPI artifact, so they are sequential by necessity. T15b regenerates
`api/openapi.json` once for both.

### Open decisions blocking T15b and T16b

Neither is resolved, and both are recorded here rather than settled silently.

1. **`purpose` has no honest journal operation.** `docs/context-retrieval.md`
   declares it journalled. `JOURNAL_OPERATIONS` has five members and none of them
   describes a served read, so the context service declares a narrow `ContextJournal`
   port instead of writing a false entry into the coordination substrate. Adding a
   sixth operation is additive, not breaking, so `contract:check` permits it — but it
   changes `GET /v1/audit`'s `operation` enum, which is the audit surface's to change.
2. **`context` still declares `dependencies: ['smart-connections']`** in the toggle
   registry, while `docs/context-retrieval.md` calls context retrieval core. Phase 1
   is zero-plugin, so the declared dependency would gate a core route behind a plugin
   that will never be installed. The service asserts the toggle only and documents
   why; the registry correction is still outstanding.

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
| Does `normalizePath` normalise to NFC, resolve `..`, and convert U+00A0? | Whether `obsidianNormalise` or `nfcNormalise` is the default in `PathNormaliser` | pending |
| Does a throwing `vault.process` callback abort the write? | Whether the optimistic write model is sound at all | pending |

Both answers are one-shot and must be recorded in [open-decisions.md](open-decisions.md)
when they arrive. Until then the code is documented-by-expectation, not verified.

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