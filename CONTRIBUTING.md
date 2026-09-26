# Contributing

Agentic Obsidian API is a new AI-first semantic vault API for Obsidian, with HTTP
and MCP interfaces over one shared core. AI agents are the primary users.

Before you contribute, read [AGENTS.md](AGENTS.md) for the architecture
invariants, the core + N features model, and the reference-project policy, then
[docs/product.md](docs/product.md) and [docs/architecture.md](docs/architecture.md).

## Repository conventions

- `docs/` is the specification. If behavior or contract changes, update `docs/`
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
- Keep `package.json` free of runtime dependencies until the HTTP server, MCP
  SDK, and auth scheme are settled. Record such decisions in
  [docs/open-decisions.md](docs/open-decisions.md).
- Never commit secrets, credentials, generated bundles, or local caches such as
  `node_modules/`, `main.js`, `dist/`, or `build/`.
- Preserve unrelated user changes. Do not rewrite history or force-push.

## Setup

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
task contract:lint     # after changing hooks, scripts, or the Taskfile

# Full local gate before committing.
task verify

# Stage and commit through the contracts.
task git:stage
task git:commit MESSAGE='type(scope): subject'
task git:push         # only when publication is explicitly required
```

A contract reports `PASS` or `FAIL`, its exit status, and a private log path.
Read the log only when a failure needs diagnosis. `task verify` runs the
structural gate, the documentation gate, the staged secret scan, and — once
`src/` exists — the typecheck, lint, test, and build contracts.

Commit messages follow Conventional Commits with a non-empty kebab-case scope, a
header of at most 100 characters, and body lines of at most 120 characters, for
example:

```text
feat(search): report index freshness in every response
```

The pre-commit hook runs `task verify` and the staged secret scan. The pre-push
hook checks the outgoing commit range and scans history. Fix the reported
failure instead of skipping it.

## Change phases

The repository is pre-implementation: it currently holds documentation, agent
skills, and the contract surface, with no `src/`. `task contract:lint` reports
the phase as `scaffold=absent` or `scaffold=present`.

`task typecheck`, `task lint`, `task test`, `task build`, and `task check` arrive
with the scaffold. Once `src/` exists, `contract:lint` fails if any of them is
missing and `task verify` runs them, so the build gate cannot be skipped.

## Changes to these documents

Changes to `AGENTS.md`, `CONTRIBUTING.md`, the architecture invariants, or the
commit convention require review. Policy questions belong in
[docs/open-decisions.md](docs/open-decisions.md) before they become code.
