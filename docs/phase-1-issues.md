# Phase 1 findings

Findings from a structural review of the Phase 1 code. Each one records what was
measured, why it matters, and what is decided about it — including where nothing
is decided yet, because an open question recorded is worth more than a confident
guess.

Read `architecture/structure.json` for the current shape of `src/`. This document
is for the *judgements* made about that shape, which a generated artifact cannot
carry.

Status vocabulary: **fixed** means the gate now prevents it. **Open** means it is
recorded and unaddressed. **Decided** means the resolution is settled but not yet
built.

## Findings

### F1 — One refusal above the ceiling named three different remedies

**Fixed.**

There were **three** copies of the byte-ceiling refusal, and `src/core/search/scan.ts`
reported the duplication in its own header rather than hiding it. Two of the three
agreed; one did not:

| | two of the three | the outlier (`scan.ts`) |
| --- | --- | --- |
| `code` | `RESULT_LIMIT_EXCEEDED` | `RESULT_LIMIT_EXCEEDED` |
| `recovery.action` | `reduce_request_budget` | `correct_request_parameters` |
| `details` | `{ parameter, requested, ceiling }` | `{ parameter, max_bytes, limit }` |

So the same request — `max_bytes` above the published ceiling — was refused with a
different remedy depending on which endpoint received it, and an agent asking
`/v1/search` for too many bytes was told to **correct its parameters** when the
parameter was perfectly well formed and only its size was refused. Priority 2 of
`AGENTS.md` failing one layer up: the recovery hint has to be as consistent as the
truncation metadata.

**The question I could not answer from the code, and how it was settled:** whether
the search variant was deliberate. It was not, and the code says so — the majority
version carries the fuller reasoning (`errors.ts` maps `RESULT_LIMIT_EXCEEDED` to
413 rather than 400 precisely *because* a published ceiling is a size problem, not a
malformed parameter), and the different `details` key is consistent with two copies
written at different times by different passes rather than with a choice.

**Resolution:** one `requireAcceptableByteBudget` in `src/core/budget.ts`, called
by all three former owners — `core/context/service.ts`, `core/search/scan.ts`, and
`adapters/http/routes/note-read.ts`. It cannot live in `core/limits.ts`, which
documents that it imports nothing at all, and it cannot live in either service,
which is what made the duplication possible in the first place: `scan.ts` could not
import it from `context/service.ts` without search depending on context.

**Why it survived this long:** nothing asserted the *remedy*. Every route's test
asserted `code`, and the search tests stopped there — while `note.test.ts` and
`links.test.ts` did assert `reduce_request_budget`, because those routes were on
the majority side. `tests/contract/search.test.ts` now asserts the recovery hint in
the same shape as the note route's assertion, which is what makes the single
declaration load-bearing rather than merely tidy.

### F2 — The truncation decision had four owners

**Fixed.**

Priority 2 of `AGENTS.md` — every response declares whether it was truncated and
names what it omitted — was owned in four places:

| Concern | Owner before |
| --- | --- |
| Accounting, `OmittedItem`, `OMISSION_REASONS` | `core/budget.ts` |
| The published ceiling | `core/limits.ts`, checked in two services (F1) |
| Response-side schema | `adapters/http/schema.ts` |
| Request-side fields (`max_bytes`, `max_items`) | `adapters/http/routes/search-read.ts`, since deleted |

The fourth is the defect: **priority 2 was owned, on its request side, by a
search route.** That is why `context.ts` had to import budget fields from
`search-read.ts`, and it is the origin of the reported friction.

**Resolution:** `src/adapters/http/budget.ts` now holds the request and response
sides of one decision together, and `src/adapters/http/search-schema.ts` holds
what is genuinely search-specific. Both sit at the adapter level rather than in
`routes/`, so no route imports another route to reach them.

### F3 — `routes/` was a flowchart, not a set of responsibilities

**Fixed.**

Parnas (1972) is explicit that decomposition from a flowchart is *"almost always
incorrect"*, and that modules should be built to hide *design decisions likely to
change*. `routes/` was named for a step in the request lifecycle, so its boundary
was always ambiguous — which is why the survey that prompted this work could not
tell a route from a library without reading every file.

Measured before the change: 21 route-to-route edges resolving to exactly **four**
shared modules — `mount.ts` (×11), `note-read.ts` (×5), `search-read.ts` (×3),
`search-runtime.ts` (×2). Eleven of fifteen routes had exactly one importer.
`search-read.ts` has since left the directory (F2), so three remain.

**Resolution:** `task architecture:spec:check` forbids route-to-route imports with
an allowlist of the remaining siblings. Each exemption is a failure waiting to be
resolved by a vertical move, so the ambiguity is now an enforced to-do list
rather than something to be inferred from the import graph.

**Note on scale:** the survey described this as *"12 of 13 files are shared
libraries."* That is not what the graph says — 11 of 15 routes are leaves. The
problem was real; it was four modules, not twelve, and it did not need a
`shared/` directory to fix.

### F4 — A `shared/` directory was the wrong instrument

**Decided. Not built.**

A lateral `adapters/http/routes/shared/` would have been reachable only from
HTTP. The moment MCP needs the same budget fields or admission seam it must either
import from inside the other adapter — a layering violation — or re-declare them,
which is the HTTP/MCP divergence `AGENTS.md` forbids. The move had to be
*vertical*, into the layer that owns the concern.

The name was also the wrong shape. "Shared" describes who imports a module, which
is a fact that changes whenever a second consumer appears, so files migrate in and
never migrate out.

### F5 — The friction was discoverability, not duplicated types

**No action needed. Recorded so it is not re-diagnosed.**

The survey's premise was *"I had to invent APIs today; I couldn't tell what already
existed."* The types were never un-shared: **347 exported type and const
declarations across 14 directories, with one duplicated name** — and that one is a
per-file `createRoute` object, not shared vocabulary. 115 exported types live under
`src/core/` and are imported directly by the adapters, beside the function that
produces them.

The real cause is file size. In a 500-code-line `note-read.ts` or a
400-code-line `search-read.ts`, the existence of `maxBytesField` in
`core/budget.ts` is genuinely invisible — which is exactly why a budget field
ended up owned by a route. Decomposing the large files is the fix; a `shared/`
directory would have relocated the invisibility.

### F6 — Eight modules exceed the documented size guidance

**Open. Reported, not enforced.**

The Obsidian sample plugin's `AGENTS.md` says *"if any file exceeds ~200-300
lines, consider breaking it into smaller, focused modules."* Counting **code**
lines, 8 of 58 modules are over 300 and 17 are over 200:

| Code lines | Total lines | Module |
| --- | --- | --- |
| 713 | 1231 | `src/contract/audit.ts` |
| 611 | 1051 | `src/core/ratelimit.ts` |
| 531 | 1202 | `src/core/context/service.ts` |
| 500 | 1133 | `src/adapters/http/routes/note-read.ts` |
| 445 | 1076 | `src/core/vault/markdown.ts` |
| 400 | 603 | `src/adapters/http/routes/search.ts` |
| 370 | 743 | `src/core/search/text.ts` |
| 361 | 924 | `src/adapters/http/middleware.ts` |

Fifty-four percent of `src/` is comment and blank line. That density is a
deliberate asset — it is why `paths.ts` records why it reimplements `normalizePath`
and why `core/runtime.ts` explains why the revision counter starts at 1 — so any
threshold must exclude comments. A `wc -l` rule would flag 27 files and measure
documentation quality instead of complexity.

`note-read.ts` is the one with a mixed load: query schemas, note assembly, the
inbound link walk, and response shaping in a single module.

**Deliberately not a gate.** Nothing fails on size yet. The threshold needs
calibrating against real decomposition work first, or it blocks every unrelated
change while the eight current violations stand.

### F7 — Documents citing files stayed true; schematics did not

**Fixed for the layout. Recorded as a general hazard.**

All 20 documents were probed for cited `src/*.ts` paths: **zero cite a path that
does not exist.** What was stale was the schematic layer — `docs/architecture.md`
listed eight directories that do not exist and omitted four that do, and the
project skill still described the repository as *"scaffolded and documented."*

The pattern is not random. A document citing `src/core/vault/paths.ts` breaks the
moment the file is renamed, so somebody notices. A tree of *planned* directories
can never break, because planned directories do not exist to break. **Staleness
lives exactly where there is no mechanical check.**

**Resolution:** the source layout is generated to `architecture/structure.json`
and compared byte-for-byte, the same move `api/openapi.json` already makes for the
HTTP contract.

**Consequence for how this repository is read:** where code and `docs/` disagree
about *behavior*, the code is right. Where a document cites a specific file, that
citation has been checked and is reliable. Where a document draws a picture —
a tree, a status line, a table of what is planned — treat it as unverified and
open the code instead. The module docstrings in `src/` are the most current
documentation here, because they are written next to the code they describe.

**Not fixed, outside this repository:** `../.opencode/skills/project/SKILL.md`
still carries a `Status: scaffolded` line and a target layout marked `[planned]`.
It is a stale *copy* rather than the tracked one — `.agent/skills/project/SKILL.md`
is the file this repository keeps, and `contract:lint` reads that one — so the
duplicate is a harness-config question, not a repository defect. Whoever owns the
parent workspace's `.opencode` directory should delete it or re-sync it, because
an agent that loads it starts from a false picture of the tree.

### F8 — Four import cycles, all declared

**Open, deliberately.** `task architecture:spec:check` compares the computed set
against `KNOWN_CYCLES`, so a *new* cycle fails and a *removed* one requires a
deliberate edit.

| Cycle | Assessment |
| --- | --- |
| `adapters/http/app.ts` + 10 route modules | Legitimate composition-root shape. The root registers the routes; a route imports the service seam the root types. Also why the route-to-route rule has to exist. |
| `core/budget.ts` ↔ `types.ts` | Both edges documented in `types.ts`. `import type` on one side, and the value import resolves to a leaf that imports nothing. Latent trap: the day `core/` wants `DEFAULT_PORT` there is a real runtime cycle. |
| `core/context/service.ts` ↔ `core/journal.ts` | Type-only both ways, so no runtime edge. Still a cycle for a reader. |
| `main.ts` ↔ `settings.ts` | Ordinary plugin lifecycle. |

### F9 — `node:crypto` in core permanently forecloses mobile

**Open. One line of documentation.**

`src/core/vault/revision.ts` imports `node:crypto`. `manifest.json` correctly sets
`isDesktopOnly: true`, but the reason is not written down, and it is not
`listener.ts` — the HTTP listener is obviously desktop. It is a **hash function in
the core**, which is the one place the guidance about avoiding Node APIs is least
expected.

The next agent to add a digest to core will not know the platform has been spent.
Worth a row in `docs/tooling.md` beside the manual `minAppVersion` floors.

### F10 — `tsconfig.json` set no `types`, which breaks on TypeScript 6

**Fixed.**

TypeScript 6.0 changes `types` to default to `[]`. The repository set nothing, so it
relied on every `@types/*` package in `node_modules` being picked up implicitly. On
upgrade, `node:*` imports and anything depending on Node globals would stop
resolving — as a wall of errors with no obvious cause.

`"types": ["node"]` is now explicit. It is the only `@types` package the source
needs: nothing declares a triple-slash `reference types`, `globals` is `false` in
vitest so no test-global types are wanted, and `@types/js-yaml` is reached through
its import rather than through the global scope. Setting it explicitly also stops
every transitive `@types` package in the tree from being loaded.

Verified rather than assumed: `task typecheck` and `task verify` both pass with it
set, so nothing was relying on the implicit enumeration.

### F9 — `node:crypto` in core permanently forecloses mobile

**Fixed. Now recorded in `docs/tooling.md`.**

`src/core/vault/revision.ts` imports `node:crypto`. `manifest.json` correctly sets
`isDesktopOnly: true`, but the reason was not written down, and it is not
`listener.ts` — the HTTP listener is obviously desktop. It is a **hash function in
the core**, which is the one place the guidance about avoiding Node APIs is least
expected. The next agent to add a digest to core would not know the platform had
been spent.

The alternative was considered and is expensive rather than easy: Web Crypto's
`crypto.subtle.digest` is the correct primitive on mobile and it is asynchronous,
which would make `revisionOf` asynchronous and would break the synchronous,
content-derived revision that read-your-writes depends on.

### F11 — `max_bytes` was declared twice, in two forms, for no stated reason

**Fixed, in part. See F12 for what could not move.**

`adapters/http/budget.ts` declared `maxBytesField` for JSON bodies while
`adapters/http/routes/note-read.ts` declared `maxBytesQueryField` for query
strings. The coercion difference is real and forced — `URLSearchParams` hands Hono
strings — but it was stated only where the second declaration happened to live, so a
reader of `budget.ts` saw one parameter and never learned the query routes used a
differently-behaved twin.

`maxBytesQueryField` now sits beside `maxBytesField` in `budget.ts`, and the
asymmetry is documented **in both directions**: a query coerces because it must, and
the body form deliberately does not, because `"50000"` in a JSON body is a string the
caller sent rather than a correctly-quoted number — a different mistake deserving a
different refusal.

The second half of F11 did **not** move, because it is F12.

### F12 — `max_items` publishes three meanings and three defaults under one name

**Open. Needs a decision this repository has not made.**

`max_items` appears in the generated document with three incompatible meanings:

| Published as | Default | Meaning | Endpoints |
| --- | --- | --- | --- |
| `max_items` | **20** | "Most results one page may hold. The byte ceiling bounds the response regardless." | `POST /v1/search/text`, `/v1/search/metadata`, `/v1/context` |
| `max_items` | **50** | "Ceiling on entries returned. Default 50." | `GET /v1/audit` |
| `max_items` | **2000** | "Ceiling on the indexed source rows the inbound link walk may visit. Default 2000, matching max_files_per_request…" | `GET /v1/note`, `/v1/note/structure`, `/v1/note/properties`, `/v1/note/links` |

One wire name, three defaults, and only the descriptions distinguish them. An agent
cannot form a model of `max_items` from the contract; it has to read each endpoint's
description separately to learn that the number means something different on each.

`max_bytes` does not have this problem — 50000 on every endpoint, with two wordings
of the same description. So this is specific to `max_items`.

**Why F11's second half stopped here.** `maxItemsQueryField` — the 2000 default —
is not a twin of `maxItemsField`; it is a different parameter that happens to share
a wire name. Moving it beside `maxItemsField` in `budget.ts` would have asserted
that it *is* a budget item count, which is the question still open. It stayed in
`note-read.ts` with a docstring saying so, and `budget.ts` points at the difference.

**This is the same failure `src/types.ts` argues against, inverted.** That module
says "a field that can never vary is not information; it teaches an agent to read it
without checking whether it was there." `max_items` is the other direction — a field
that means three different things teaches an agent to read it without checking
*where* it is.

**Needs a decision, and it is not a small one:**

- Rename the inbound-walk parameter (a **breaking** contract change requiring an API
  version bump), or
- keep the name and make the divergence explicit in `docs/api-contract.md`, which
  leaves an agent to discover it per endpoint, or
- converge the defaults, which changes behaviour agents may already rely on.

Priority 1 of `AGENTS.md` is durable contracts, and priority 2 is that an agent must
be able to reason about its budget. This is where the two meet.

## What this document is not

It is not a task list. F1, F2, F3, F9, F10, and half of F11 were fixed during this
review; F6, F8, and F12 are open; F4, F5, and F7 are recorded so they are not
re-diagnosed from scratch. `docs/roadmap.md` decides what gets built next, and
`docs/open-decisions.md` records anything that changes the agreed direction —
particularly F12, if the answer is a version bump.