# Handoff — smaller answers and no loops, built

Written 2026-12-25. Branch `main`. Nothing is pushed. The plan, with every measurement, is
[token safety and loops](../plans/2026-12-25-1149-token-safety-and-loops.md). All of its tasks are done.

## Start here

1. **Ask the user before copying the new build to the real vault.** The one there is `ac6db4d`, without any of this.
   Copy `main.js`, `manifest.json`, and `styles.css`, and leave `data.json` alone.
2. Before the first use, in that vault's settings: "Change notes", "Delete notes", and "Templates" off, and the
   `size check` credential revoked, because its token was pasted into a chat. The user was told, and has not said it is done.
3. Clients connect again after the update, because the tool list changed.
4. The request log, Part B of the [logging plan](../plans/2026-12-25-1109-api-logging.md), is **not confirmed**. Ask first.

## What is new for an agent

- `change_note` makes a small change in one call. `plan_changes` and `apply_changes` stay for a whole new text and a delete.
- The first call opens a session and names it. `open_session` is optional.
- `read_note` takes `section`. `read_note_links` has pages and takes `path_prefix`.
- An unknown field is refused by name. A cursor survives an edit. The third identical answer carries a warning.
- A `reader` does not see the four tools that change notes.

## Measured

- With the same tasks and model as before, input tokens fell by 47 to 77%, and every run was right. A short lookup still costs
  more than on the older API: 26k tokens against 17k.
- `task e2e:check` passes in Obsidian 1.16.2. The write load test over MCP passes: 720 changes, none lost, none twice. It
  failed once on one 103 ms freeze, limit 100, while other checks ran on the same machine.

## Not known

- Once, the first search by meaning found nothing without saying why. See [known issues](../known-issues.md).
- Whether the user's client gives the model each answer twice, as text and as structured content.
- Agents have not used the new version on real notes.
