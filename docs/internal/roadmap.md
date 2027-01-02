# Roadmap

Phases are ordered so that the durable contract exists before the capability it
describes, and so that the concurrency machinery is in place before anything
that can contend.

## Where this is going

One user's team of up to five agents, one of them the lead, reading and writing the
vault safely, with every agent session visible.

| Phase | State | What works when it is done |
| --- | --- | --- |
| 0 Foundation | Complete | — |
| 1 Core read path | Complete | One agent can read and search |
| 2 Team reads | Complete | Five agents can read at once, proven in real Obsidian |
| 3 Roles and sessions | Complete | You decide what agents may do, and see who is connected |
| 5a Read-only MCP | Complete | Agents connect with no code, get a session automatically, and read as a team |
| 4 Safe writes | Complete | Agents edit notes without losing work, and you can undo |
| 5b MCP write tools | Complete | The same MCP agents can edit |
| 5c The rest of the basics | Complete | Agents can look around, find today's note, and read long notes |
| 5d Semantic search and templates | Complete | Agents search by meaning and use your templates |
| 6 Search index and integrations | **Next** | Fast search on large vaults |
| 7 Release hardening | Planned | Safe to publish |

**The table is the build order.** Read-only MCP comes before writes, because sessions only
become automatic with MCP, and a real team reading the vault teaches us something before
the riskier write path is built. It keeps the number 5 because other documents refer to it.

Each phase ends with an **exit check**. The next one does not start until it passes.

## Phase 0 — Foundation (complete)

- Repository contracts: Taskfile, Git hooks, commitlint, secret scanning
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

The semantic endpoint was left out here and came in 5d. See [search.md](search.md).

## Phase 2 — Team reads (complete)

The target is a team, not a swarm; see
[concurrency.md](concurrency.md#the-team-model). Task by task in
[phase-2-tracker.md](phase-2-tracker.md).

1. **Fix the slot leak — done.** The five note-read routes release their in-flight slot
   on success and on failure. `tests/contract/admission.test.ts` holds it with the real
   limiter rather than the no-op stub.
2. **Run a read load test in real Obsidian — done.** `task e2e:load`, at 1, 3, 5, and 10
   agents, window visible and hidden. Five pass everywhere; ten, which was information and
   not a gate, does not.
3. **Act on the result — nothing to change.** Hidden search is as fast as visible on
   Obsidian 1.15.1, so the timer yield stayed. Phase 3 later found that a *minimized* window
   does slow it, and replaced the timer.

**Exit check:** five agents search and read at once, nothing stays locked afterwards, and
the editor stays responsive, window visible or hidden.

**Already built, during Phase 1:**

- Per-credential file-read budgets with a global circuit breaker
- Global in-flight cap, per-request deadline, cooperative yielding
- Fair per-credential scheduling
- Shared result cache keyed on vault revision
- Snapshot guarantees verified by test
- The `vault.process` probe: a throwing callback aborts the write, so the optimistic
  model is sound. Recorded in
  [open-decisions.md](open-decisions.md#provisional-and-verified), with full results in
  the [tracker](phase-1-tracker.md#the-probe-answers)

## Phase 3 — Roles and sessions (complete)

The design is [credentials.md](credentials.md). Task by task in
[phase-3-tracker.md](phase-3-tracker.md).

1. **One journal per plugin**, so a listener restart no longer erases it.
2. **Role store:** `reader` and `writer`, only the token hash saved, and saved in a way
   that an unrelated settings change cannot erase.
3. **Session store and `POST /v1/sessions`:** in memory, ends after an hour unused, at
   most 10 live per role credential.
4. **Login check:** a session is required on every vault route. `/v1/capabilities` stays
   open without one.
5. **Attribution:** `parent_id` and a session-opened event in the journal, plus a read
   count and the last note for each live session. The write count came with Phase 4.
6. **Settings screen:** create and revoke roles, see and end live sessions.

**Exit check:** two sessions from one role credential appear separately, each with its own
limits. A `reader` is refused every write scope. Revoking the role ends both on their next
request.

**Already built:** the four-step check order, the scope check, the hot-applied listener
with visible bind failures, and the `caller` block in `GET /v1/capabilities`.

## Phase 4 — Safe writes (complete)

The design is [write-model.md](write-model.md). Tasks and results are in the
[Phase 4 plan](plans/2026-12-24-2140-phase-4-safe-writes.md).

1. **Choose the journal's exact path and file format.** It lives outside the vault; see
   [write-model.md](write-model.md#where-it-is-and-for-how-long).
2. **Durable journal:** survives a restart, keeps previous content, retains writes
   separately from reads. Its format is frozen here, before the first write ships.
3. **One operation end to end:** `append_to_section` through plan, apply, verify, and
   undo, with an expected revision and an idempotency key. Everything hard is proven on
   the smallest case.
4. **The other operations**, including create, which needs its own existence guard
   because two concurrent creates both succeed in Obsidian. Delete ships last, behind its
   own toggle.
5. **Write load test** at 5 agents, with deliberate conflicts on one note.

**Exit check:** no update is lost in the load test, a retry never applies twice, and undo
works after Obsidian restarts. Passed 2026-12-24.

## Phase 5 — MCP adapter

### 5a — Read-only, right after Phase 3 (complete)

Tasks and results are in [phase-5a-tracker.md](phase-5a-tracker.md).

- Read, search, and context tools over the same services and the same schemas
- One session per agent, opened with the `open_session` tool
- `/mcp` on the existing listener, behind its own enable switch
- Copy-MCP-client-config action minting a role credential
- Shared budget, limits, and error codes with HTTP

**Exit check:** a team of MCP agents, lead included, completes a real research task on the
test vault, and each one is visible as its own session. Passed 2026-12-24.

### 5b — Write tools, right after Phase 4 (complete)

Tasks and results are in the [Phase 5b plan](plans/2026-12-24-2258-phase-5b-mcp-write-tools.md).

- The plan, apply, verify, and undo tools, over the same write path as HTTP

**Exit check:** the same team completes an editing task with no lost update, and its
changes can be undone. Passed 2026-12-24.

### 5c — The rest of the basics (complete)

Tasks and results are in the [basic API plan](plans/2026-12-24-2353-basic-api.md).

- Folders, tags, property names, the daily note, and the open notes, over HTTP and MCP
- Notes longer than one answer, read in parts

**Exit check:** an agent finishes a task that needs all of them without being told which tools to use.
Passed 2026-12-24.

### 5d — Semantic search and templates (complete)

Tasks and results are in the [plan](plans/2026-12-25-0011-semantic-search-and-templates.md).

- Search by meaning and related notes, with the index of Smart Connections
- Notes from the user's own Templater templates, planned and undone like any other change

**Exit check:** an agent finds a note that shares no word with the question, and fills in a template, without being
told which tools to use. Passed 2026-12-25.

## Phase 6 — Retrieval index and integrations

- In-plugin SQLite index with FTS5, validated on read against
  `mtime + size + hash`
- Background, incremental, cancellable, resumable index build with job status, in a child
  process if the load tests show it is needed
- ~~Dataview behind its toggle.~~ Built early, and dropped on 2027-01-02, see [open-decisions.md](open-decisions.md)
- The `prepare` seam, so an external rules layer can be applied under a
  precondition and journalled
- Each integration as a typed adapter in `src/integrations/`

## Phase 7 — Release hardening

- TLS, additive to the existing contract
- Optional LAN bind, refused until TLS is enabled
- Optional legacy `/legacy` adapter, only if migration demand is real
- Compatibility matrix against minimum and current Obsidian versions

**Exit check:** a clean install works on the oldest and newest supported Obsidian.

## Explicitly deferred

- Swarm operation: ten or more agents with no lead. Reopens on a passing load test
- Custom roles and per-token scope selection
- Remote or LAN access beyond loopback
- A CLI or SDK adapter
- Multi-tenant or shared-vault operation
- Programmatic credential management; if it returns, it needs a local transport
  trust anchor or a pairing code, not a bearer token
- File locks, both acquisition and `meta.lock`. The lead assigns notes instead
- Streaming change events, beyond what MCP already needs
