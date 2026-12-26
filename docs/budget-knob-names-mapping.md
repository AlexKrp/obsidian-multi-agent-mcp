# Budget knob rename — full mapping

The complete plan for renaming the request budget knobs, written before any of it
is executed. Every number here was extracted from the code and from
`api/openapi.json`, not remembered.

**Status: all four changes applied.** Branch `refactor/budget-knob-names`:

| # | Change | Commit |
| --- | --- | --- |
| 2 | `max_items` → `max_results` | `4883137` |
| 3 | `max_inbound_rows` split out | `3b5aaad` |
| 4 | `max_bytes` → `max_response_bytes` | `bf4554c` |
| 5 | documentation | `f01339d` |
| — | `max_link_rows_walked` published (F13) | `a9a29a5` |

`max_entries` was dropped in favour of `max_results` on `GET /v1/audit` too: it was a vocabulary
distinction rather than a semantic one, and one page-size rule is better than two.

## Read this first — three namespaces share these words

`max_items` and `max_bytes` name **three different things** across this repository, and only one
of them is a request knob:

| Namespace | Where | Renamed? |
| --- | --- | --- |
| Request knobs | `max_response_bytes`, `max_results`, `max_inbound_rows` | **yes** |
| Omission reasons | `meta.omitted[].reason` | **no** |
| Published limits | `max_bytes_per_response`, `max_files_per_request`, `max_link_rows_walked` | **no** |

The omission reasons are the trap. They are quoted string literals, so a mechanical rename skips
them — but a rename that *did* reach them would break every agent reading `meta.omitted`, and
`contract:check` would not notice, because enum narrowing is undetectable by the auditor.

```ts
// core/budget.ts — the published RESPONSE vocabulary. DO NOT RENAME.
export const OMISSION_REASONS = [
  'max_items',      // ← an agent reads this out of meta.omitted[].reason
  'max_bytes',
  'deadline', 'rate_limit', 'path_filter', 'depth_limit', 'cursor', 'not_cached',
  'retention', // the journal's own bound, not the caller's budget
] as const;
```

Those nine values are the `reason` enum in `OmittedItem`, which the generated
document publishes. **Renaming them would break every agent that reads
`meta.omitted`**, and `task contract:check` would **not catch it** — the auditor
records in its own header that enum narrowing is undetectable.

Measured exposure: **221 occurrences to rename, 77 to leave alone**, and the two
sets are interleaved in the same files and often the same line. Change 4 added a
third set on top: `max_bytes_per_response` in `LIMITS` and `GET /v1/capabilities`.

```ts
// core/context/service.ts — both kinds on adjacent lines
omissions.push(omitted(request.path, 'max_items', 'inbound'));   // KEEP
const budget = createBudget(request.max_bytes, request.max_items); // RENAME BOTH
```

A repo-wide `sed` would corrupt the contract silently. That is the reason this
document exists.

## The three-way split, corrected

An earlier draft of the plan claimed `max_items` had three meanings. That was
wrong, and the correction changed the shape of the fix. There are **two**:

| Endpoint | default | What it bounds | Call site |
| --- | --- | --- | --- |
| `POST /v1/search/text`, `/v1/search/metadata` | 20 | results returned | `core/search/scan.ts:320` |
| `POST /v1/context` | 20 | bundle items returned | `core/context/service.ts:586` |
| `GET /v1/audit` | 50 | journal entries returned | `routes/audit.ts:532` |
| `GET /v1/note` | 2000 | returned items **only** | `routes/note.ts:218` |
| `GET /v1/note/properties` | 2000 | returned items **only** | `routes/properties.ts:172` |
| `GET /v1/note` and `/v1/note/properties` | — | published `max_inbound_rows`, have no walk | **avoided** — see below |

### The second trap, found while implementing

`GET /v1/note/properties` shared `structureQuerySchema` with `GET /v1/note/structure`, which
was correct while the two were field-for-field identical. Adding `max_inbound_rows` to the shared
schema **published a walk knob on an endpoint that never walks** — the same error this document
warns about three sections above, made by the mechanism this document itself recommends.

It is why sharing a schema is a coupling, not just a convenience: two operations with identical
*parameters today* are not two operations with identical *behaviour*, and a parameter is part of
the behaviour.

Resolved by splitting `propertiesQuerySchema` out of `structureQuerySchema`. The cost is two
component names an agent must choose between rather than one; the benefit is that no endpoint
promises a walk it will not perform.
| `GET /v1/note/structure` | 2000 | returned items **and the inbound walk** | `routes/structure.ts:178` |
| `GET /v1/note/links` | 2000 | returned items **and the inbound walk** | `routes/links.ts:474` |

`GET /v1/note` and `GET /v1/note/properties` have **no inbound walk**. So naming
their knob `max_inbound_rows` would describe something those endpoints never do.
The `maxItemsQueryField` docstring is itself the source of that error — it
documents the walk, and four endpoints share the field.

**The actual defect:** on `structure` and `links`, one knob silently does two jobs.
`walkInboundRows` charges the caller's page budget:

```ts
// routes/note-read.ts:874-877 — per row: one item, zero bytes
if (blockingReasons(spent, 0, 1).length > 0) {
    return { rows: null, budget: spent };
}
spent = spend(spent, 0, 1);
```

So raising `max_items` to get more items back also raises the walk ceiling nobody
asked about, and lowering it to cap an expensive walk silently caps the page. The
walk spends **zero bytes**, so it needs only an item budget and can be fully
separated.

## Planned contract changes

| # | Change | Kind | Where |
| --- | --- | --- | --- |
| 1 | `max_bytes` → **`max_response_bytes`** | breaking rename | all 8 operations |
| 2 | `max_items` → **`max_results`** | breaking rename | `search/text`, `search/metadata`, `context`, `note`, `note/structure`, `note/properties`, `note/links` |
| 3 | ~~`max_items` → `max_entries`~~ — **dropped**, see status | — | — |
| 4 | **`max_inbound_rows`** | **additive, optional** | `note/structure`, `note/links` only |

Defaults are unchanged: 50000, 20, 50, 2000, and `max_inbound_rows` defaults to
2000 (`max_files_per_request`) so behaviour is preserved.

**Why `max_response_bytes`:** `GET /v1/capabilities` already publishes the limit as
`max_bytes_per_response`, so the knob should carry the same word. `max_bytes` in a
*request* is ambiguous about direction.

**Why renaming beats documenting:** one wire name meaning two things forces an
agent to read each operation's description separately. It is the mirror of the rule
`src/types.ts` argues — a field that can never vary teaches an agent to read it
without checking, and a field that means two things teaches an agent to read it
without checking *where* it is.

## Two behaviour changes, stated up front

**1. Separating the walk budget changes `structure` and `links` accounting.**
Today the walk spends the page allowance, so a fixed `max_items` can return fewer
items than its own limit. After the split the page can return the full limit. That
is a fix, and it moves `returned_bytes` / `returned_items` on two endpoints.

**2. Refusal messages name the knob, so they must move with it.**
`requireAcceptableByteBudget` in `core/budget.ts` builds
`recovery.parameters.parameter: 'max_bytes'` and the message `` `max_bytes is N…` ``.
If the knob is renamed and the strings are not, the API tells an agent to fix a
parameter that no longer exists. These are response payloads, so `contract:check`
will not flag them. Same for the string at `routes/structure.ts:127` and the
recovery hint at `routes/search.ts` / `routes/context.ts`.

## Where the gate will and will not help

| Check | Catches |
| --- | --- |
| `task api:spec:check` | any drift between routes and the committed document. **The real gate for this work.** Read the diff: only the four intended names may move. |
| `task contract:check` | **nothing here.** Its breaking-change check is asymmetric: `removed_field` is walked on the **response** side only, and the request side checks only newly **required** fields. A request-parameter rename is silently permitted. |
| `task contract:check` (enum narrowing) | not detected, by its own documentation. Renaming `OMISSION_REASONS` would pass and break the contract. |
| `task test` | behaviour, including the contract tests that assert refusal shapes. |
| `task typecheck` | the internal identifier renames. |

Discipline comes from this document and from the decision recorded in
[open-decisions.md](open-decisions.md), not from the gate. Both gaps are recorded
in that document's "Request-side field removal" row.

## Per-file work

Counts are rename-to-do / leave-alone. Source paths are repository-relative.

### Wire keys — the published request schema object keys

| File | Lines | Change |
| --- | --- | --- |
| `adapters/http/routes/search.ts` | 141, 142, 167, 168 | `SearchTextRequest`, `SearchMetadataRequest`: both keys |
| `adapters/http/routes/context.ts` | 134, 144 | `ContextRequest`: both keys |
| `adapters/http/routes/audit.ts` | 189, 197 | both keys — `max_results` / `max_response_bytes` |
| `adapters/http/routes/links.ts` | 328, 329 | both keys |
| `adapters/http/routes/note-read.ts` | 1069, 1070, 1083, 1084 | `NoteQuery`, `NoteStructureQuery`: both keys |

### Exports to rename

| Current | New | File |
| --- | --- | --- |
| `maxBytesField` | `maxResponseBytesField` | `adapters/http/budget.ts` |
| `maxBytesQueryField` | `maxResponseBytesQueryField` | `adapters/http/budget.ts` |
| `maxItemsField` | `maxResultsField` | `adapters/http/budget.ts` |
| `maxItemsQueryField` | `maxResultsQueryField` **and** a new `maxInboundRowsQueryField` | `adapters/http/routes/note-read.ts` |
| `ScanRequest.max_bytes` / `.max_items` | `.max_response_bytes` / `.max_results` | `core/search/scan.ts:258-259` |
| `SearchTextRequest` fields | same | `core/search/text.ts:178-179` |
| `SearchMetadataRequest` fields | same | `core/search/metadata.ts:118-119` |
| `ContextReadRequest` fields | same | `core/context/service.ts:454,459` |

### Response strings that name a knob

| File | Line | What |
| --- | --- | --- |
| `core/budget.ts` | 92, 96, 106, 111, 113 | refusal message, `recovery.parameters.parameter`, `details.parameter` |
| `adapters/http/routes/structure.ts` | 127 | user-facing message naming `max_items` |
| `adapters/http/routes/search.ts`, `routes/context.ts` | recovery hints | must name the new knob |

### Internal call sites (rename for coherence, not published)

`core/search/scan.ts:305,320,327-329` · `core/search/text.ts:372-373,499,504` ·
`core/search/metadata.ts:267-268` · `core/context/service.ts:586,617,626,1017,1057,1065,1171`
· `adapters/http/routes/search.ts:516-517,565-566` · `routes/context.ts:363-364` ·
`routes/note.ts:218` · `routes/structure.ts:178` · `routes/properties.ts:172` ·
`routes/links.ts:474` · `routes/audit.ts:532`

### Leave alone — the published omission reasons

`core/budget.ts:126-127` (`OMISSION_REASONS`) · `core/budget.ts:144`
(`BudgetOmissionReason`) · every `omitted(…, 'max_items' | 'max_bytes', …)` call ·
`tests/unit/budget.test.ts` (12 of 13 occurrences) · `tests/unit/envelope.test.ts` (8 of 11) ·
`tests/contract/audit.test.ts` (4) · `tests/unit/context.test.ts` (6) · `tests/contract/note.test.ts` (3) ·
`tests/contract/links.test.ts` (3) · `tests/contract/context.test.ts` (2) ·
`tests/unit/search-text.test.ts` (2) · `tests/contract/structure.test.ts` (2) ·
and one each in `tests/contract/properties.test.ts` and `tests/contract/search.test.ts`.

### Tests

`max_items` rename-to-do by file: `unit/context.test.ts` 25 · `unit/search-text.test.ts` 16 ·
`contract/audit.test.ts` 9 · `core` mirrors `search-metadata.test.ts` 7 · `unit/limits.test.ts` 4 ·
`contract/{links,note,structure}.test.ts` 4 each · `contract/search.test.ts` 3 · `unit/envelope.test.ts` 3 ·
`contract/properties.test.ts` 3 · `unit/budget.test.ts` 1 · `contract/{capabilities,health}.test.ts` 1.

`max_bytes` rename-to-do: `unit/context.test.ts` 8 · `unit/search-text.test.ts` 7 ·
`unit/budget.test.ts` 6 · `unit/limits.test.ts` 5 · `contract/audit.test.ts` 6 ·
`contract/{note,search}.test.ts` 4 each · `unit/envelope.test.ts` 4 · `unit/search-metadata.test.ts` 3 ·
`contract/links.test.ts` 4 · `contract/properties.test.ts` 2 · `contract/{capabilities,context,health}.test.ts` 1.

### Docs

`api-contract.md` (6 / 5) · `phase-1-issues.md` (5 / 9) · `context-retrieval.md` (2 / 4) ·
`search.md` (2 / 3) · `open-decisions.md` (2 / 2) · `architecture.md` (1 / 1) ·
`concurrency.md` (1 / 0).

## Commit sequence

Each commit regenerates `api/openapi.json`, and each is expected to be silent on
`contract:check` — see the gate table above.

As executed, on `refactor/budget-knob-names`:

| Commit | Contents |
| --- | --- |
| `4883137` | `max_items` → `max_results` across all 8 operations |
| `3b5aaad` | `max_inbound_rows` split out; `linkCountsFor` no longer returns a budget |
| `bf4554c` | `max_bytes` → `max_response_bytes` across all 8 operations |
| `a9a29a5` | `max_link_rows_walked` published — the walk's default had been borrowing a file-read limit's name |

with `3198fad` (this document), `f5fa909`, and `f01339d` recording the reasoning as each step landed.

Order rationale: `max_response_bytes` last of the renames, because it touches every operation
including those already changed, so it is cheapest against a settled tree. The additive split
lands before the renames it depends on being settled.

### The third namespace, which I missed and the gate caught

This document catalogued two namespaces. There are **three**, and the third is
`max_bytes_per_response` — the published limit on `GET /v1/capabilities`, which an agent
**paces against** rather than sends.

Change 4's rename reached it and produced `max_response_bytes_per_response`, which
`task contract:check` rejected immediately:

```
[breaking] removed_field: #/components/schemas/PublishedLimits declares max_bytes_per_response
in the baseline at HEAD and no longer declares it
```

The cause is worth recording: this document's own justification for `max_response_bytes` was
that it *aligns with* `max_bytes_per_response`. So the string sat inside the pattern being
replaced. It is a good reminder that the sentence endorsing a name is not a rule about which
names exist.

Note the asymmetry, because it is the whole gate story in one line: this was a **response-side**
rename and `contract:check` saw it instantly. Every request-side rename in changes 2 through 4
passed the same gate silently.

The three namespaces, complete:

| Namespace | Where | Renamed |
| --- | --- | --- |
| Request knobs | `max_response_bytes`, `max_results`, `max_inbound_rows` | yes |
| Omission reasons | `meta.omitted[].reason` — `max_items`, `max_bytes` | **no** |
| Published limits | `max_bytes_per_response`, `max_files_per_request` | **no** |

## A note on this document's own accuracy

Every file:line citation above was extracted from the code and then **checked back**
against it — 47 references, one off-by-one corrected. That check is not the repo's
own, though: `task docs:check` resolves only backticked paths beginning `src/`,
`scripts/`, `.agent/`, or `.githooks/`, so the bare module paths used here
(`core/budget.ts`, `adapters/http/routes/search.ts`) are **not** mechanically
verified, and a stale line number in this file will not fail any gate.

That is the same hazard as F7 in [phase-1-issues.md](phase-1-issues.md) — a document
that no check can reach rots quietly — applied to a document that exists precisely to
prevent rot elsewhere. Treat it as stale on contact: verify a citation before trusting
it.

## Open decisions

These are not decided here.

1. **`max_inbound_rows` default.** Proposed: 2000, reusing `max_files_per_request`,
   which is the value the shared knob already used, so no behaviour changes.
2. **Whether the walk's byte cost stays zero.** It is charged `spend(spent, 0, 1)`
   with a comment explaining that an unserialised index row cost no bytes. If that
   is right, the split is clean. Confirm before implementing change 4.
3. **Whether `max_results` is the right word for `context`.** It assembles a
   bundle — headings, links, properties — rather than a ranked result list.
   `max_bundle_items` may be more honest. The endpoints share one field, so this
   either applies to all three or needs a per-endpoint name.
4. **Whether the two-name split is worth it at all** versus documenting the
   double duty and leaving one knob. Cheaper, but leaves an agent to discover the
   coupling by reading two call sites.