# Roadmap

Phases are ordered so that the durable contract exists before the capability it
describes, and so that the swarm-safety machinery is in place before anything
that can contend.

## Phase 0 — Foundation (complete)

- Repository contracts: Taskfile, Husky, commitlint, secret scanning
- Documentation set and the two priorities
- Plugin scaffold: manifest, esbuild, TypeScript, vitest, eslint with the
  official Obsidian rules
- Toggle registry, capability report, feature gate
- Response envelope and the shared error type

## Phase 1 — Core read path (complete)

Everything here works with **zero third-party plugins**. Twelve routes, delivered task by
task in [phase-1-tracker.md](phase-1-tracker.md); every row is `done` but `A30`, which is
blocked on Phase 7.

- Path policy: `normalizePath`, traversal and `.obsidian` denial
- Content-hash revisions
- Note read returning content, properties, headings, and link counts in one call,
  with `?include=` to narrow
- Structure, properties, links with `direction`
- Bounded lexical search with cache-based pre-filtering
- Metadata search served entirely from the cache
- Context assembly with a byte budget and declared omissions
- Change journal, populated from the first release
- Contract generation from schemas, plus `task contract:check`
- Route contract tests and the generated OpenAPI document

The semantic endpoint is **not part of v1**. It was previously specified as a
declared, gated surface — present in the contract, answering `FEATURE_DISABLED` —
on the reasoning that a declared endpoint beats a 404. It is dropped: a
declared-but-unreachable endpoint is a promise the version cannot keep, and it
costs a round trip to learn what `GET /v1/capabilities` could have said outright.
Both shipped searches are core, needing no plugin, no toggle, and no index. The
`search` feature stays in the registry for Phase 6 and says so in its own
description. See [search.md](search.md).

## Phase 2 — Swarm controls

Some of this lands with Phase 1; this phase completes and hardens it.

- Per-credential file-read budgets with a global circuit breaker
- Global in-flight cap, per-request deadline, cooperative yielding
- Fair per-credential scheduling
- Shared result cache keyed on vault revision
- Provenance and snapshot guarantees verified by test

The last of these — verifying empirically that a throwing `vault.process` callback
aborts the write, which the whole optimistic model depends on — was **run during Phase 1**
and the answer was that the model is sound. It was pulled forward because Phase 4's write
path cannot be designed on an assumption, and the answer is recorded in
[open-decisions.md](open-decisions.md#provisional-and-verified) with the full probe
results in the [tracker](phase-1-tracker.md#the-probe-answers).

## Phase 3 — Credentials and the HTTP surface

- Two credential tiers, `scoped` and `session`, hashed at rest and revocable
- Settings-UI token creation, shown once, with `last_used_at` for cleanup
- The four-step check order on every route
- Hot-applied listener with visible bind failures
- `GET /v1/capabilities` with `limits` and `caller`
- Contention metadata: `meta.lock` on read, write, and failure paths

## Phase 4 — Safe writes

- `plan_changes` with dry-run and diff
- `apply_changes` with expected revisions and idempotency keys
- `verify` with per-file results and new revisions
- `undo_changes` from the journal
- Journal format frozen before the first write ships

## Phase 5 — MCP adapter

- Semantic tools over the same services and the same schemas
- `/mcp` on the existing listener, behind its own enable switch
- Copy-MCP-client-config action minting a scoped token
- Shared budget, limits, and error codes with HTTP

## Phase 6 — Retrieval index and integrations

- In-plugin SQLite index: FTS5 plus vectors, validated on read against
  `mtime + size + hash`
- Background, incremental, cancellable, resumable index build with job status
- First-party semantic search behind the `search` toggle, with a declared
  provider and honest index-freshness reporting
- Template capability detection and `execute_template`
- Dataview behind its toggle
- The `prepare` seam, so an external rules layer can be applied under a
  precondition and journalled
- Each integration as a typed adapter in `src/integrations/`

## Phase 7 — Release hardening

- TLS, additive to the existing contract
- Optional LAN bind, refused until TLS is enabled
- Optional legacy `/legacy` adapter, only if migration demand is real
- Compatibility matrix against minimum and current Obsidian versions

## Explicitly deferred

- Remote or LAN access beyond loopback
- A CLI or SDK adapter
- Multi-tenant or shared-vault operation
- Programmatic credential management; if it returns, it needs a local transport
  trust anchor or a pairing code, not a bearer token
- File-lock acquisition, as distinct from lock metadata
- Streaming change events, beyond what MCP already needs
