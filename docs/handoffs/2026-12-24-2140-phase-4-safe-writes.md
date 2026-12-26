# Handoff — start Phase 4, safe writes

Written 2026-12-24. Branch `main`, HEAD `1af54b0`. No remote is configured and nothing is pushed.

## Start here

1. Read `docs/plans/2026-12-24-2140-phase-4-safe-writes.md`. It is a plan with seven decisions for the user, not yet approved.
   **Write no code before they are.**
2. Then `docs/write-model.md`, and "Consequences for the write model" in `docs/open-decisions.md`.
3. The first task is P4-1, a probe in real Obsidian. Ask before opening it.

**Exit check:** no update is lost in the load test, a retry never applies twice, and undo works after
Obsidian restarts.

## State

- Phases 1, 2, 3, and 5a are complete. Results: `docs/phase-5a-tracker.md`.
- Read-only MCP works with Claude Code: seven tools, one session for each agent. Tools are generated
  from the API, so a change to a route reaches both.
- The last full test run was on `9fd3ea7`: 1,278 tests. After `1af54b0` only the commit gate, lint,
  and the contract tests ran.
- Tested in Obsidian 1.15.1. The search changes in `9fd3ea7` were not run on 1.16.2, the newest version.
- Open problems, all in one list: `docs/known-issues.md`.

## Where Phase 4 plugs in

| Task | Code | Watch for |
| --- | --- | --- |
| Journal on disk | `ChangeJournal` in `src/core/journal.ts`, created once in `src/main.ts` | It is in memory, one window for everything. Core may not touch files: the disk part belongs in `src/integrations/` |
| Writing a note | `src/core/vault/ports.ts` and `src/integrations/obsidian-vault.ts` | The ports only read today. The `vault.process` callback must stay synchronous |
| Switches | `note-write` and `changes` in `src/toggles.ts` | Decision 6 merges them. Capabilities list every feature, so tests and the contract change |
| Scopes | `writer` in `src/core/auth/credentials.ts` | The role already has the write scopes, and no route uses them |
| Write counts | Live sessions in `src/settings.ts` | They show reads only |
| MCP | `TOOL_TEXTS` in `src/adapters/mcp/tools.ts` | Not in this phase: write tools are Phase 5b |

## What the user decided

- **Team, not swarm.** Up to five agents with a lead.
- **Build order:** 4, 5b MCP write tools, 6, 7.
- The journal is a local file outside the vault.
- Fix a wrong answer that does not say so before new features, and check fixes in real Obsidian.
- `equals` became required inside v1, because v1 is unreleased.
- **Handoffs, plans, and research** go in `docs/handoffs/`, `docs/plans/`, and `docs/research/`: a new
  file for each one, named by date, time, and topic.

## Working here

- Use `task` contracts only; `task contracts:list` shows them. Never `--no-verify`.
- Run gate parts side by side: `task verify:commit`, `task lint`, `task test`, `task build`.
- After any `src/` change run `task architecture:spec`. After a route, schema, limit, or tool text
  change, run `task api:spec` too.
- Watch a test fail before fixing. The stand-in for Obsidian can share a wrong belief with the code, so
  add a question to `task e2e:check` when it could not have shown the bug.
- Isolated Obsidian: `task e2e:up`, `task e2e:check`, `task e2e:load -- --agents 5 --transport mcp`,
  `task e2e:down`, `task e2e:reset`. `e2e:check` needs the seed vault, without `Load/`. Before a reset,
  check that the vault holds only the seed and `Load/`.
- To test another Obsidian version, set `E2E_LIVE_USERDATA` to a folder that holds only its
  `obsidian-<version>.asar`.
- Never touch `../vault/Obsidian` through the filesystem.
- Commit scopes are kebab-case, and `e2e` is rejected. `git:stage-paths` splits paths at spaces: use
  `Alpha*` for a name with a space.
- Ask before committing, and before opening Obsidian. Each yes so far covered one commit or one run.
