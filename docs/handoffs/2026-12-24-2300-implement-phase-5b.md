# Handoff — implement Phase 5b, MCP write tools

**Phase 5b is done. Kept as history, see the newest file in this folder.**

Written 2026-12-24. Branch `main`, HEAD `cf36d60`. No remote is configured and nothing is pushed.

## Start here

1. Read the [Phase 5b plan](../plans/2026-12-24-2258-phase-5b-mcp-write-tools.md). It is approved: do not
   reopen its decisions without new evidence.
2. Do P5b-1 and P5b-2 together. They need no Obsidian.
3. Run `task api:spec`, `task architecture:spec`, then the gate parts side by side:
   `task verify:commit`, `task lint`, `task test`, `task build`.
4. **Ask the user** before the commit, and before P5b-3, which opens Obsidian and uses Claude usage.

Keep the task states in the plan up to date, and record results there.

## State

- No Phase 5b code exists yet. The plan, this file, and one line in the previous handoff may still be
  uncommitted.
- Not known until P5b-3: whether Claude Code sends `operation` as an object. The plan says what to do
  if it does not.

## Where to look

| What | Where |
| --- | --- |
| Tool texts, and schemas built from the routes | `src/adapters/mcp/tools.ts` |
| The `/mcp` guard, and the call into the app | `src/adapters/mcp/endpoint.ts` |
| The operation shapes and the three routes | `src/adapters/http/routes/changes.ts` |
| The hint to fix, in `undoNow` | `src/core/changes/service.ts` |
| Tests to extend | `tests/contract/mcp.test.ts` |
| Load test | `scripts/e2e-load-writes.py`, `scripts/e2e-load.py` |

The working rules are under "Working here" in the
[previous handoff](2026-12-24-2250-phase-5b-mcp-write-tools.md). They still hold.
