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
| 494 | 1185 | `src/adapters/http/routes/note-read.ts` |
| 472 | 1110 | `src/core/context/service.ts` — was 515 before F8 moved the journal port out |
| 445 | 1076 | `src/core/vault/markdown.ts` |
| 395 | 598 | `src/adapters/http/routes/search.ts` |
| 369 | 742 | `src/core/search/text.ts` |
| 361 | 924 | `src/adapters/http/middleware.ts` |

Live figures — regenerate with `task architecture:spec` rather than trusting this table, since
nothing checks it. The count is still 8, because F8 and F13 moved code *out* of two files and
`includes.ts` plus `errors.ts` landed well under the threshold.

Fifty-four percent of `src/` is comment and blank line. That density is a
deliberate asset — it is why `paths.ts` records why it reimplements `normalizePath`
and why `core/runtime.ts` explains why the revision counter starts at 1 — so any
threshold must exclude comments. A `wc -l` rule would flag 27 files and measure
documentation quality instead of complexity.

`note-read.ts` is the one with a mixed load: query schemas, note assembly, the
inbound link walk, and response shaping in a single module. It also shrank during this review —
the budget fields and the walk knob moved out — so its remaining bulk is more clearly one concern
split into two files than it was.

Suggested order, easiest first so the risky work lands on a settled tree: `contract/audit.ts`
(pure functions over two documents, so splitting cannot change behaviour), then `core/search/text.ts`,
`adapters/http/middleware.ts`, `core/vault/markdown.ts`, `core/ratelimit.ts`,
`adapters/http/routes/note-read.ts`, `adapters/http/routes/search.ts`, and `core/context/service.ts`
**last** — widest blast radius, and the file F8 already touched once.

**Deliberately not a gate.** Nothing fails on size yet. The threshold needs
calibrating against real decomposition work first, or it blocks every unrelated
change while the eight current violations stand.

### F7 — Documents citing files stayed true; schematics did not

**Fixed for the layout. Recorded as a general hazard.**

All 20 documents were probed for cited `src/*.ts` paths: **zero cite a path that
does not exist.** What was stale was the schematic layer — `docs/internal/architecture.md`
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

### F8 — Four import cycles, two of them worth breaking

**Both breakable cycles are now fixed. `KNOWN_CYCLES` is down to two, both deliberate.**

`task architecture:spec:check` compares the computed set against `KNOWN_CYCLES`, so a *new*
cycle fails and a *removed* one requires a deliberate edit. That is the enforcement; this is the
disposition.

| Cycle | Members | Disposition |
| --- | --- | --- |
| `adapters/http/app.ts` + 10 route modules | 11 | **Keep.** Legitimate composition-root shape: the root registers the routes, a route imports the service seam the root types. Also *why* the route-to-route rule exists. |
| `core/budget.ts` ↔ `types.ts` | 2 | **Fixed.** The error vocabulary moved to `src/errors.ts`, which imports nothing. |
| `core/context/service.ts` ↔ `core/journal.ts` | 2 | **Fixed.** The port moved beside its implementation; `include` vocabulary split into `core/context/includes.ts`. |
| `main.ts` ↔ `settings.ts` | 2 | **Keep.** Ordinary plugin lifecycle. |

### Step 1 — move the `ContextJournal` port into `journal.ts` — **DONE**

A consumer holds the port and the implementation conforms to it, which is Cockburn's dependency
inversion:

```ts
// core/context/service.ts — the PORT, one method, declared beside its consumer
export interface ContextJournal { recordContextRead(record: ContextReadRecord, nowMs: number): void }
// core/journal.ts — the IMPLEMENTATION
export class ChangeJournal implements ContextJournal { … }
```

The port lived in `service.ts` because that is where it is *used*, so `journal.ts` imported back
to satisfy it while `service.ts` imported `journal.ts` for `ChangeJournal`.

**It needed one prerequisite the diagnosis missed.** `ContextReadRecord.include` is a
`ContextInclude`, which also lived in `service.ts`. Moving the record without moving the vocabulary
would have reversed the arrow rather than removed it. So the `include` vocabulary is now
`src/core/context/includes.ts` — a fact about the **contract**, shared by the request schema, the
assembler, and the journal entry, with three readers and one definition.

That is the same shape as two precedents already in the repository: `core/vault/ports.ts` holds
`VaultPorts`, and `core/dependencies.ts` holds `DependencyProbe` — a port and its shared
vocabulary, with the implementation beside them.

`KNOWN_CYCLES` is down to three. The `context/service` ↔ `journal` entry is removed, and the
removal is annotated in `scripts/check-boundaries.py` rather than deleted silently, so the next
reader knows it was fixed rather than missed.

### Step 2 — move the error vocabulary out of `types.ts` — **DONE**

```text
types.ts  ──import type──▶  core/budget.ts     (BudgetReport, OmittedItem)
budget.ts ──import───────▶  types.ts           (ApiError)
```

Both edges were load-bearing, so neither could be deleted — and deleting the first would have
meant declaring a second `OmittedItem`, the drift a single declaration exists to prevent.

`src/errors.ts` now holds `ERROR_CODES`, `ErrorCode`, `RETRYABLE_CODES`, `RecoveryHint`,
`ApiErrorOptions`, `ApiError`, and `isApiError`, and **imports nothing** — not `obsidian`, not
`types.ts`, not `core/`. `types.ts` re-exports all of it, so the 23 modules that import
`ApiError` are unaffected. The 21 that were importing a *value* now import from `errors.js`
directly, which leaves `types.ts` a type-only barrel for them.

**A barrel and a dependency are not the same thing.** `types.ts` re-exporting from `errors.ts` is
a legitimate convenience; `budget.ts` *depending* on the barrel that re-exported from `budget.ts`
was the illegitimate part. That distinction is what made this a 141-line move rather than a
refactor of every error call site in the repository.

**`KNOWN_CYCLES` is down to two**, both deliberate: the 11-member composition-root shape, and
the plugin lifecycle.

### What is deliberately not being done

No cycle was removed from `KNOWN_CYCLES` to make a gate pass — the checker *fails* on a stale
entry, and each removal is annotated in `scripts/check-boundaries.py` with why the edge existed
and what broke it. A silent deletion would hide the next one.

### F9 — `node:crypto` in core permanently forecloses mobile

**Fixed. Now recorded in `docs/internal/tooling.md`.**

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

### F12 — `max_items` published two meanings under one name

**Fixed. Renamed and, on two routes, split.**

The knob was `max_items` everywhere, meaning page size — except on `GET /v1/note/structure`
and `GET /v1/note/links`, where one budget served both the page **and** the inbound link
walk, so raising it to get more items back silently raised a walk ceiling nobody asked about
and lowering it to cap an expensive walk silently capped the page.

| Now | Replaces | Scope |
| --- | --- | --- |
| `max_results` | `max_items` | all 8 operations — one meaning: what comes back |
| `max_response_bytes` | `max_bytes` | all 8 operations — the response size ceiling |
| `max_inbound_rows` | *nothing* | `note/structure` and `note/links` only, default 2000 |

The byte knob was renamed on the reasoning that `GET /v1/capabilities` publishes the limit as
`max_bytes_per_response` and the knob should carry the same word. See
[budget-knob-names-mapping.md](budget-knob-names-mapping.md) for the full plan, the per-file
work, and the **three** namespaces that share these words.

Three things this cost, recorded so they are not repeated:

1. **`max_results` means the same thing everywhere now**, which is the whole point. An agent
   learns one rule rather than reading each operation's description.
2. **`returned_items` is now 0** on the two note routes that walk. It was 3 — two rows plus
   the walk's own cost — so it was measuring the server's work and presenting it as the
   answer. A row in a graph is a *line*, charged bytes like `outbound` and `unresolved`,
   not an item.
3. **`GET /v1/note/properties` had to be split off `structureQuerySchema`.** It shared the
   schema, so adding the walk knob published it on an endpoint that never walks — the same
   mistake this finding describes, made by the mechanism that fixes it. Two component names
   is the cheaper cost.

#### The two gaps that make this unsafe to redo blind

Both are recorded in `docs/internal/open-decisions.md` and neither is closed:

- **`contract:check` cannot see a request-side rename.** `removed_field` is walked on the
  response side only; the request side checks newly **required** fields. This rename passed
  the gate silently. `api:spec:check` was the only thing that caught it.
- **`OMISSION_REASONS` shares both words.** `'max_items'` and `'max_bytes'` are published
  *response* values in `OmittedItem.reason`, unrelated to the request knobs. A repo-wide
  rename would have broken every agent reading `meta.omitted`, and enum narrowing is
  undetectable by the auditor. 221 occurrences were renamed and 77 deliberately left.
- **`max_bytes_per_response` is a third namespace**, the published limit on
  `GET /v1/capabilities`. The `max_bytes` → `max_response_bytes` rename reached it, and this
  gate caught it — the one case in the series where a rename was visible here, because it was
  on the **response** side. Reverted; `PublishedLimits` is unchanged.

### F13 — The inbound walk's default was a file-read limit wearing a row count's name

**Fixed. Corrected on the cost model, then resolved by naming, not by capping.**

**The original framing was wrong, and worth recording why.** It read: *neither knob has a
ceiling, so a caller can make the server walk the whole link index.* That assumes the walk is
expensive. It is not:

```ts
// src/integrations/obsidian-vault.ts — the entire cost of the walk
linkSnapshot(): Promise<LinkSnapshot> {
  return Promise.resolve(linkSnapshot(metadataCache.resolvedLinks, metadataCache.unresolvedLinks));
}
```

`resolvedLinks` is already in memory. The walk deep-freezes a copy, then does one map lookup per
row. **No file is read**, so `max_files_per_request` — a limit on file reads — never governed it
in the first place, and the controls that *do* bound this walk (`request_deadline_ms`,
`concurrent_scans`) were already doing the job.

**What was actually wrong:** `max_inbound_rows` defaulted to `max_files_per_request`. One number
under two names describing different operations, so an agent could not tell whether raising one
raised the other.

**Resolution:** `max_link_rows_walked: 2000` is now published in `GET /v1/capabilities`, with the
value unchanged. Nothing about any response moves. The knob's own description now says it is a
default rather than a ceiling, so an agent does not pace itself as though exceeding it is refused.

**Value raised later.** After Phase 2 the default went from 2,000 to 50,000, because a default
note read lost its backlink count in any larger vault. Copying the link table costs far more than
walking it, so the low default saved almost nothing.

**Why no 413 ceiling.** `RESULT_LIMIT_EXCEEDED` for a request that is not too large is a lie, and
the request is not too large — it is bounded twice over by deadline and in-flight cap. Refusing
would reject something the server can serve safely.

**The precedent that settled it.** `/v1/context` caps its own inbound walk at 200, and that
number does **not** transfer: its walk costs an `mtime` stat per candidate — real I/O — while this
one costs a lookup. A cap borrowed from the I/O case would have been arbitrary here. Two inbound
walks, two costs, two numbers, and `limits.ts` now says why.

### What the state was before the fix

`max_items` appeared in the generated document with three incompatible defaults, and the third
row is the one this finding is about — its description named the inbound walk on **all four** note
routes, two of which never walk:

| Published as | Default | Meaning | Endpoints |
| --- | --- | --- | --- |
| `max_items` | **20** | "Most results one page may hold. The byte ceiling bounds the response regardless." | `POST /v1/search/text`, `/v1/search/metadata`, `/v1/context` |
| `max_items` | **50** | "Ceiling on entries returned. Default 50." | `GET /v1/audit` |
| `max_items` | **2000** | "Ceiling on the indexed source rows the inbound link walk may visit. Default 2000…" | `GET /v1/note`, `/v1/note/structure`, `/v1/note/properties`, `/v1/note/links` |

That description was itself the source of the misreading: it was written where the field was
declared rather than where each route used it, so it generalised a two-route behaviour to four.
An earlier draft of the rename plan believed it and proposed naming all four `max_inbound_rows`,
which would have been a new false statement rather than a corrected one.

**The rule this violated, stated so it is not repeated.** `src/types.ts` argues that
"a field that can never vary is not information; it teaches an agent to read it without
checking whether it was there." `max_items` was the mirror of that: a field that meant
different things on different endpoints taught an agent to read it without checking
*where* it was. Priority 1 of `AGENTS.md` is durable contracts and priority 2 is that an
agent can reason about its budget; this is where the two met.

**The options, and what each would have cost:**

- *Rename the walk parameter* — chosen, and the reason it was cheap is the finding recorded
  in `docs/internal/open-decisions.md`: `git tag` is empty and the version is `0.0.0`, so v1 was never
  published and the rename broke no existing caller. After the first tag the same rename is a
  version bump.
- *Document the divergence and keep the name* — rejected. It leaves the ambiguity exactly where
  an agent meets it, in prose, and F7 is the standing evidence that prose here does not hold.
- *Converge the defaults* — rejected. 20, 50, and 2000 each fit what they bounded; 2000 is the
  scale of a vault-wide scan and forcing 20 onto the walk would publish `inbound: null` for
  almost every real note. Converging the *semantics* was the fix; converging the *numbers* was
  not.

### F14 — `docs:check` resolved no code references at all

**Fixed. 71 references now checked, up from zero.**

`check_code_references()` skipped every token starting with a `CODE_PREFIX` — and `src/` was the
first member of that tuple. So **all 101 backticked `src/`, `scripts/`, and `.githooks/`
references in the documentation set were unchecked**, which is the staleness pattern of F7
reproduced inside the very check written to prevent it.

The skip predated the rule and was there so illustrative snippets like
`` `./.agent/skills/<name>/SKILL.md` `` would not be resolved. It exempted the references most
likely to rot: a `file:line` goes stale the moment anything above it moves, and nothing said so.

**What it found on first run:**

| Broken reference | Where | Nature |
| --- | --- | --- |
| `src/core/context/service.ts:635` | `phase-1-tracker.md` | moved by the F8 port move — now a banner comment |
| `src/core/context/service.ts:452` | `phase-1-tracker.md` | same |
| `src/integrations/obsidian-vault.ts:278` | `phase-1-tracker.md` | still correct, but line-pinned |
| two `scripts/` entries | `knowledge-api-needs.md` | **never existed here** — another system's files |

The three line references were **dropped to bare file paths** rather than renumbered. That tracker
is a historical log: an entry recording "the harness violated the vault port contract" is history,
and rewriting it to point at today's line 278 would make the record claim something it never said.
A file path carries the same information and cannot rot.

`knowledge-api-needs.md` turned out to be a **whole-table problem**, not two bad links: it maps
the API onto a knowledge-governance system whose `config/`, `validators/`, `evidence/`,
`templater/`, and `scripts/` all live in that system's vault. Twenty-one paths, none of them in
this repository. The document now says so above the table, and the checker exempts **that document
by name** rather than by prefix — a prefix exemption would silently disable the check for any
document that happened to mention `scripts/`, which is the hole this item closed.

Two things deliberately not done: no `file:line` is checked *for accuracy* (only the file part is
resolved), because a line that moved without its file moving cannot be detected without parsing the
claim; and `.agent/skills/**` is excluded as vendored, since those documents describe their own
projects' trees.

## What this document is not

It is not a task list. **F1, F2, F3, F8, F9, F10, F11, F12, F13, and F14 were fixed
during this review.** F6 is the only open finding. F4, F5, and F7 are recorded so they are not
re-diagnosed from scratch. `docs/internal/roadmap.md` decides what gets built next, and
`docs/internal/open-decisions.md` records anything that changes the agreed direction.