# Handoff — install in the real vault

Written 2026-12-25. Branch `main`, last code commit `1c096df`. No remote is configured and nothing is pushed.
This is the place to start.

## Start here

1. The next step is to install the plugin in the user's real vault. It was offered and **not approved yet**. Ask
   first.
2. If the user wants something else, the other open choices are a private remote (all work exists on one computer
   only) and a license, before anybody else uses the code.

## State

- Seventeen MCP tools over 23 HTTP routes. Agents can browse, read, search by word and by meaning, change notes
  with Undo, and use Templater templates.
- The last work was a trial on a private copy of the real vault, and fixes for what it showed: the
  [plan](../plans/2026-12-25-0011-semantic-search-and-templates.md), section "Trial on a copy of a real vault".
- On the code of `1c096df`, all 1,448 tests, the build, `task contract:check`, and `task e2e:check` passed, in
  Obsidian 1.15.1. They ran before the commit and were not repeated after it.
- Not tested: several agents searching by meaning at once, a much larger vault, and an online model in Smart
  Connections.
- Phase 6 now holds only a faster index, Dataview, and the `prepare` seam. None is needed yet.
- Open problems are in [known-issues.md](../known-issues.md).

## Installing it

The steps are in the [README](../../README.md). For this vault, also:

- **The port is taken.** The older `obsidian-api` plugin is enabled there and set to 27124, which is our default
  too. Give ours another free port in its settings, such as 27125, before switching MCP on. Do not change the other
  plugin.
- Run `task build` first, because `main.js` is not in Git. Copy only `main.js`, `manifest.json`, and `styles.css`.
- Ask the user to have a recent backup before "Change notes" is switched on.
- The user switches the plugin on, chooses the features, and creates the credential. Suggest a `reader` first.
- Before "Templates" is switched on, the user should look through the templates folder, because templates run code.
- Two of the 38 templates stay refused, because their scripts write files themselves. One of them makes ADRs.
- Vault files under `.obsidian/plugins/` are ignored by the Git repository of the vault.

## The real vault

- On 2026-12-25 the user allowed opening its files, for the trial. That was reading. It was not changed.
- `../vault/Obsidian` is a dead link. Obsidian's own list of vaults has the real path.
- Test on a private copy outside the vault, and delete the copy afterwards. Keep file times exact when copying,
  or semantic search marks every note as changed.
- Nothing from the vault goes into this repository.

## Working here

- Use `task` contracts only; `task contracts:list` shows them. Never `--no-verify`.
- Run gate parts side by side: `task verify:commit`, `task lint`, `task test`, `task build`.
- After any `src/` change run `task architecture:spec`. After a route, schema, limit, or tool text change, run
  `task api:spec` too.
- Isolated Obsidian: `task e2e:up`, `task e2e:check`, `task e2e:down`, `task e2e:reset`. How to run real agents
  against it is in the [Phase 6 handoff](2026-12-24-2330-start-phase-6.md).
- Commit scopes are kebab-case, and `e2e` is rejected.
- Ask before committing.
