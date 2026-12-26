# Handoff — start Phase 5a, read-only MCP

**Done: Phase 5a is complete. Kept as history, see the newest file in this folder.** Written 2026-12-24.
Repository `agentic-obsidian-api`, branch `main`, HEAD `ed0a975`. No remote is configured,
nothing is pushed. The tree is clean apart from this file.

## Start here

1. Read `docs/roadmap.md` "Phase 5", `docs/agent-tools.md`, "How a session opens" in
   `docs/credentials.md`, and "MCP transport" in `docs/transport.md`.
2. Settle the three questions below. They decide the shape of the tasks.
3. Write `docs/phase-5a-tracker.md` in the style of `docs/phase-3-tracker.md`: small tasks, each
   with its own check. Link it from `docs/README.md`, `SUMMARY.md`, the doc table in
   `AGENTS.md`, and `docs/roadmap.md`.

**Exit check:** a team of MCP agents, lead included, completes a real research task on the
test vault, and each one is visible as its own session.

## Settle first

1. **How a tool reaches the same logic as its route.** Text search, metadata search, and
   context assembly are in `src/core/`. The note, links, structure, and properties routes do
   much of their work in `src/adapters/http/routes/`. Either move that into core, which
   `docs/architecture.md` asks for, or let a tool call the app in process. Do not copy it.
2. **MCP SDK or not.** `@modelcontextprotocol/sdk` is not installed. A runtime dependency must
   be recorded in `docs/open-decisions.md`, or `task contract:lint` fails. `main.js` is 734 KB
   today, so check what it adds.
3. **Which MCP client first.** Open decision 3. It fixes the format that "Copy MCP client
   config" writes, and it is the user's call.

## State

- Phases 1, 2, and 3 are complete. Results: `docs/phase-3-tracker.md`.
- Last commits: `c1e8c8e` roles and sessions, `a5a90ed` Phase 3 closed, `ed0a975` search while
  minimized. The full gate passed on each.
- Five agents pass the load test in real Obsidian 1.15.1: visible, minimized, and minimized
  for over five minutes.

## Where Phase 5a plugs in

| Task | Code | Watch for |
| --- | --- | --- |
| Enable switch | `servedTransports` in `src/adapters/http/app.ts`, composed in `src/main.ts` | It refuses to advertise MCP today. `docs/transport.md` specifies the switch and the `TRANSPORT_DISABLED` answer; settings only have `restEnabled` |
| MCP without REST | `startListener()` in `src/main.ts` | The listener starts only when REST is on. `docs/transport.md` wants either switch to bind the port |
| Session per connection | `CredentialStore.open`, `end`, and `identify` in `src/core/auth/credentials.ts` | Every request needs the role credential and the MCP session id: the id alone proves nothing. Subagents sharing one connection count as one agent |
| Session ended or timed out | Same store | A session ends after 1 hour unused. Decide what the MCP client sees and how it reconnects |
| Tools | `docs/agent-tools.md`, read-only rows only | Generated from the route schemas. Same error codes and limits as HTTP |
| Read counts and last note | `services.sessions?.recordRead(...)` in each route | Tools must count too, or MCP agents look idle in settings |
| Copy MCP client config | `src/settings.ts`, beside "New credential" | It creates a `reader` role unless the user picks `writer`. Never save or log the token |

## Seen, not fixed

- **Nobody has looked at the new settings screen in real Obsidian.** It is only tested against
  a stand-in. Look at "New credential", "Credentials", and "Live sessions" the next time an
  isolated window is open.
- **A clearly larger vault can still have searches cut off while minimized.** Five agents need
  up to 3.2 of the 5 seconds at 2,000 notes. The Phase 6 index is the answer.
- **One search was cut off just after the window was restored**, before the search fix. It was
  not reproduced, and its cause is unproven.
- **Two synced devices.** A role revoked on one stays valid on the other until the plugin
  reloads there, and that device's next save can bring it back.
- **An agent cannot end its own session** over HTTP. It times out, or the user ends it.
- **The live-session write count** waits for the first write, in Phase 4.
- **Older Obsidian versions are unchecked.** Open decision 9, Phase 7.
- **Ten agents failed the load test in Phase 2**, and it has not been repeated since the search
  fix. Five is the supported size.

## What the user decided

- **Team, not swarm.** Up to five agents with a lead.
- **Two kinds of credential.** Roles, and short-lived sessions created automatically when an
  agent session wants access. Sessions exist for visibility.
- **Build order:** 3 (done), **5a read-only MCP**, 4, 5b MCP write tools, 6, 7.
- **Try a risky fix in the running test window before changing code.**
- Ordinary reads are not logged one by one: live sessions show counts and the last note.
- The durable journal is a local file outside the vault. Exact path and format: start of
  Phase 4.

## What Claude chose, open to change

- Roles are only `reader` and `writer`; there is no `lead` role.
- Sessions end after 1 hour unused; at most 10 live per role credential.
- A role credential can only open sessions, never touch the vault.
- Revoking a role deletes its record; the journal keeps the id.
- `caller` reports `expires_at` but not `last_used_at`.
- File locks are deferred. A conflict is retried at most twice, then goes to the lead.

## Working here

- Use `task` contracts only; `task contracts:list` shows them. Never `--no-verify`.
- Gate parts can run side by side: `task verify:commit`, `task lint`, `task test`,
  `task build`. Together they equal `task verify`.
- After any `src/` change, even a line count, run `task architecture:spec`. After a route,
  schema or limit change, run `task api:spec` too.
- Commit scopes must be kebab-case, and the linter rejects `e2e`.
- Stage explicit paths with `task git:stage-paths PATHS="..."`, or this file ships.
- Ask before committing, and before opening an isolated Obsidian window. Every yes so
  far covered one commit or one run, and all of them are used up.
- The isolated instance: `task e2e:up`, `task e2e:load -- --agents 5` (add `--window minimized`),
  then `task e2e:down` and `task e2e:reset` for `../test-vault`. Before a reset, check that the
  vault holds nothing but the seed and the generated `Load/` notes. Never touch `../vault/Obsidian` through the filesystem.
- When code and docs disagree about behaviour, the code is right. Prove a fix by watching
  its test fail first.

## Left alone on purpose

- Audits, the Phase 1 tracker, and some code comments still say "swarm". So does one OpenAPI
  description: "cheap under a swarm of agents".
- `F6` in `docs/phase-1-issues.md`: eight modules over the size guidance.
- `A30`, the TLS seam: blocked on Phase 7.
- `../notary/docs/first-product-thesis.md` is a separate product idea, not this roadmap.
