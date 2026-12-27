# Contributing

Multi-Agent MCP is a new AI-first semantic vault API for Obsidian, with HTTP
and MCP interfaces over one shared core. AI agents are the primary users.

Before you contribute, read [AGENTS.md](AGENTS.md) for the architecture
invariants, the core + N features model, and the reference-project policy, then
[docs/internal/product.md](docs/internal/product.md) and [docs/internal/architecture.md](docs/internal/architecture.md).

## Repository conventions

- `docs/internal/` is the specification. If behavior or contract changes, update `docs/internal/`
  in the same change.
- Reach the repository only through `Taskfile.yml` contracts. Do not run `npm`,
  `tsc`, `vitest`, or raw `git` commands, and never bypass a hook with
  `--no-verify`.
- One core behind two adapters. HTTP and MCP must not contain separate search or
  vault logic.
- Only `integrations/` may touch third-party plugin internals such as
  `app.plugins.*`.
- Every capability that is not core lives behind a named toggle in the toggle
  registry, enforced in the feature service rather than at the route or tool.
- Record every runtime dependency, with the reason, in
  [docs/internal/open-decisions.md](docs/internal/open-decisions.md).
- Report a vulnerability as [SECURITY.md](SECURITY.md) says, not in an issue.
- Never commit secrets, credentials, generated bundles, or local caches such as
  `node_modules/`, `main.js`, `dist/`, or `build/`.
- Preserve unrelated user changes. Do not rewrite history or force-push.

## Setup

You need Node.js, [Task](https://taskfile.dev), and [Betterleaks](https://github.com/betterleaks/betterleaks) 2, which the
hooks use to look for secrets.

```sh
task deps:node        # install the locked tooling dependencies
task hooks:install    # install the Husky hook integration
```

Task, Husky, Node, and Python are local developer tooling. The contract scripts
are standard-library Python and shell only.

## Workflow

```sh
# Discover the available contracts.
task contracts:list

# Run the ones your change affects.
task docs:check        # after any documentation change
task manifest:check    # after touching manifest, versions, or package version
task contract:lint     # after changing hooks, scripts, or the Taskfile

# Full local gate before committing.
task verify
task check             # typecheck, lint, test, build

# Stage and commit through the contracts.
task git:stage
task git:commit MESSAGE='type(scope): subject'
task git:push         # only when publication is explicitly required
```

A contract reports `PASS` or `FAIL`, its exit status, and a private log path.
Read the log only when a failure needs diagnosis. `task verify` runs the
structural and documentation gates, the staged secret scan, typecheck, lint, tests, and the build.

Commit messages follow Conventional Commits with a non-empty kebab-case scope, a
header of at most 100 characters, and body lines of at most 120 characters, for
example:

```text
feat(search): report index freshness in every response
```

The pre-commit hook runs `task verify:commit` and the staged secret scan. The pre-push
hook runs the full `task verify`, checks the outgoing commits, and scans history. Fix the
reported failure instead of skipping it.

CI runs the same checks on every pull request. See [docs/internal/tooling.md](docs/internal/tooling.md), "CI".

## Pull requests

Fork the repository, make one change per pull request, and open an issue first when it is a large
one. The title becomes the commit message on `main`, so it follows the same convention. Add a line
to [CHANGELOG.md](CHANGELOG.md) under `## Unreleased`, at the top, when users or agents notice the change.

`task e2e:check` asks a real Obsidian and needs macOS. You do not have to run it, but say so.

## Obsidian compatibility

`minAppVersion` is `1.13.0`, required by the declarative settings API. It is
enforced, not documented: the `obsidianmd/no-unsupported-api` lint rule compares
every Obsidian API call against it. If you introduce a newer API, raise
`minAppVersion` and `versions.json` in the same change. See
[docs/internal/tooling.md](docs/internal/tooling.md).

## Changes to these documents

Changes to `AGENTS.md`, `CONTRIBUTING.md`, the architecture invariants, or the
commit convention require review. Policy questions belong in
[docs/internal/open-decisions.md](docs/internal/open-decisions.md) before they become code.
