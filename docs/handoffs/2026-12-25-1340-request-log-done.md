# Handoff — request log built

Written 2026-12-25. Branch `main`. Nothing is pushed. The plan, with the measurements, is
[API logging](../plans/2026-12-25-1109-api-logging.md). All of its tasks are done.

## Start here

1. The real vault got the build of `80ce308` on 2026-12-25, with the user's approval and `data.json` untouched. It takes effect
   after a restart of Obsidian. That build has **no request log**. Ask before copying a newer one.
2. Before the first use, in that vault's settings: "Change notes", "Delete notes", and "Templates" off, and the
   `size check` credential revoked, because its token was pasted into a chat. The user has not said it is done.
3. Clients connect again after the update, because the tool list changed.
4. Then the first real run, by the user's own agent, with a `reader`. Look at the request log afterwards.

## What is new

- A line for every request, in `logs/` beside the change history. What it holds and never holds is in
  [security.md](../security.md), and how to read it in [testing.md](../testing.md).
- On by default. The switch, the folder, and "Clear request log" are under Diagnostics.
- `task e2e:check` asks about it, and `task e2e:load -- --log off` runs without it.

## Not known

- Nobody has looked at the new settings rows on a screen.
- The open points of the [earlier handoff](2026-12-25-1252-smaller-answers-done.md) still stand.
