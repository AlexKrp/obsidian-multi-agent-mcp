# Handoff — start Phase 5b, MCP write tools

**The plan is written. Kept as history, see the newest file in this folder.**

Written 2026-12-24. Branch `main`. Phase 4 is finished, in the commit that adds this file. No remote is
configured and nothing is pushed.

## Start here

1. Read `docs/write-model.md`, then "5b" in `docs/roadmap.md` and `docs/agent-tools.md`.
2. Write the Phase 5b plan in `docs/plans/` and get it approved before any code.

**Exit check for 5b:** the same team as in Phase 5a completes an editing task with no lost update, and
its changes can be undone.

## State

- Agents change notes over HTTP: `POST /v1/changes/plan`, `/apply`, `/undo`. Results and the choices
  made while building are in `docs/plans/2026-12-24-2140-phase-4-safe-writes.md`.
- Both switches, "Change notes" and "Delete notes", are off by default.
- Checked in Obsidian 1.15.1 and 1.16.2. Not on Windows or Linux.
- Open problems, all in one list: `docs/known-issues.md`.

## Where the code is

| What | Where | Watch for |
| --- | --- | --- |
| What each operation does to the text | `src/core/changes/operations.ts` | Pure functions. A new operation starts here |
| Plan, apply, undo, the queue, keys | `src/core/changes/service.ts` | The revision check inside `writer.edit` must stay synchronous |
| The history on disk | `src/integrations/change-store.ts` | Format version 1 is frozen: undo reads entries written by older versions |
| Writing to Obsidian | `src/integrations/obsidian-writer.ts` | The only place that changes a note |
| Tests over a mock vault and real files | `tests/support/changes-harness.ts` | `openChanges` with the same `root` is a restart |

## For Phase 5b

- Tools are generated from the routes: add texts to `TOOL_TEXTS` in `src/adapters/mcp/tools.ts`.
- `operation` in the plan body is a union inside an object, so the tool still has properties to list.
  Check that Claude Code accepts it.
- `/mcp` allows only `max_request_body_bytes`, 16 KiB. Note text needs `max_change_body_bytes`.
- `read_revision` is not a tool. `read_note` already returns the revision.
- `task e2e:load -- --writes` works over REST only.

## Working here

- Use `task` contracts only; `task contracts:list` shows them. Never `--no-verify`.
- Run gate parts side by side: `task verify:commit`, `task lint`, `task test`, `task build`.
- After any `src/` change run `task architecture:spec`. After a route, schema, limit, or tool text
  change, run `task api:spec` too.
- Isolated Obsidian: `task e2e:up`, `task e2e:check`, `task e2e:load -- --writes`, `task e2e:down`,
  `task e2e:reset`. Its change history is in its own temporary home, not the user's.
- To test another Obsidian version, set `E2E_LIVE_USERDATA` to a folder that holds only its
  `obsidian-<version>.asar`.
- Never touch `../vault/Obsidian` through the filesystem.
- Commit scopes are kebab-case, and `e2e` is rejected. `git:stage-paths` splits paths at spaces.
- Ask before committing, and before opening Obsidian.
