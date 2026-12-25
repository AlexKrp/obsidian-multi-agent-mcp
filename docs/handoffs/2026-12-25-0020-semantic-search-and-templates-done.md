# Handoff — semantic search and templates are done

Written 2026-12-25. Branch `main`. No remote is configured and nothing is pushed. This is the place to start.

## Start here

1. Run `git status`. If this work is not committed yet, ask the user before committing.
2. Read the [plan](../plans/2026-12-25-0011-semantic-search-and-templates.md), with its results.
3. Ask the user what comes next. Choices that are theirs:
   - Install it in the real vault and use it for some days. A trial on a copy is done, see the plan.
   - A private remote. All work exists on one computer only.
   - A license, before anybody else uses the code.

## State

- Seventeen MCP tools over 23 HTTP routes.
- The test vault has Templater and Smart Connections installed, both off after `task e2e:up`. `task e2e:check`
  switches them on. See [testing.md](../testing.md).
- Phase 6 now holds only a faster index, Dataview, and the `prepare` seam. None is needed yet.
- Open problems are in [known-issues.md](../known-issues.md).

## Working here

The rules in the [Phase 6 handoff](2026-12-24-2330-start-phase-6.md) still hold, also for running real agents
against the isolated Obsidian.
