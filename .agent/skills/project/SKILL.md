---
name: project
description: Project-specific architecture, maintenance tasks, and unique conventions for this repository. Load when performing project-wide maintenance or working with the core architecture.
---

# Project Context

Unique context for the Agentic Obsidian API repo: target layout, conventions,
commands, and maintenance tasks that differ from general Obsidian development.

Read `AGENTS.md` first — it holds the hard rules, the reference-project policy,
and the core + N features model. This skill holds the detail.

## Purpose

To provide guidance on project-specific structures and tasks that differ from
general Obsidian development patterns.

## When to Use

- Scaffolding or restructuring `src/`.
- Adding a service, route, MCP tool, or feature toggle.
- Running builds, version bumps, or releases.
- Deciding how to use the reference project `../obsidian-api`.

## Project Overview

- **Identity**: product `Agentic Obsidian API`, plugin display name
  `Agentic Obsidian`, plugin ID `agentic-obsidian-api`, MCP server
  `agentic-obsidian`, API version `v1`. Never reuse the reference's `rest-api` ID.
- **Status**: pre-implementation. The repo holds `docs/` and `.agent/skills/`
  only — there is no `src/`, no `manifest.json`, and no build yet.
- **Stack**: TypeScript with `strict: true`, esbuild emitting CJS `main.js`,
  vitest, eslint 9 flat config. Same toolchain *shape* as the reference, chosen
  deliberately — see the reference audit before copying any of its config.
- **Runtime dependencies are undecided.** The HTTP server, MCP SDK, and auth
  scheme are all open in `docs/open-decisions.md`. Do not add a dependency
  without stating the reason in the change.
- **Key directories**: `docs/` (the spec), `.agent/skills/` (this skill set),
  `src/` and `tests/` (to be created).

## Target source layout

Proposed, not yet built — confirm or amend it at scaffolding time rather than
drifting away from it silently.

```text
src/
  main.ts              plugin entry, lifecycle, listener management
  settings.ts          settings tab and typed settings
  toggles.ts           the typed feature-toggle registry
  types.ts             shared types, error codes, and the quarantined
                       interfaces for unstable Obsidian internals
  core/                the only place with vault, search, and write logic
    vault/             read, write, revisions, path policy
    search/            semantic adapter, lexical fallback, index freshness
    context/           context assembly and budgets
    changes/           plan / apply / verify / undo, audit journal
    audit/
  features/            one directory per toggleable feature
    <feature>/
      service.ts       feature logic, gated by its own toggle
      toggle.ts        this feature's registry entry
  adapters/
    http/              routes, auth, envelope, error mapping, OpenAPI
    mcp/               tool definitions and argument mapping
  integrations/        typed adapters for Smart Connections, Templater,
                       Dataview, periodic-notes
tests/
  contract/            API and MCP contract tests
  unit/
```

**Layering invariants** — enforce these, they are what keep HTTP and MCP honest:

- `core/` never imports from `adapters/`.
- `features/<f>/service.ts` never imports another feature. Cross-feature work
  goes through `core/`.
- Only `integrations/` touches `app.plugins.*` or `app.internalPlugins.*`.
- The toggle check lives in the feature service, so both adapters inherit it
  rather than each re-implementing it.

## Core + N features

The capability model, in one paragraph: a small always-on **core** (envelope and
error codes, `GET /v1/capabilities`, health/status, note read, revision read,
audit query) plus **N toggleable features** (search, context, note write,
changes, templates, commands, Dataview, delete, events, legacy adapter). Every
feature defaults to off. Full rules are in `AGENTS.md`; the practical
consequences for you as an implementer:

- Adding a capability means adding a registry entry in `toggles.ts` plus a
  `features/<name>/toggle.ts`, not just a route.
- A toggle that is off must produce a typed `FEATURE_DISABLED` error from the
  service layer, and must appear in `GET /v1/capabilities` as off.
- Never gate a capability by returning empty results. Silent no-ops are the
  failure mode this model exists to prevent.

## Project-Specific Conventions

- **Toggles**: declare in `toggles.ts`; never read a raw setting inside a
  handler or tool. Enforce in the feature service, not at the edge.
- **Errors**: one stable string `code` per failure mode, drawn from the set in
  `docs/api-contract.md`. Add a new code to that doc in the same change.
- **Dependency injection**: pass an explicit context object to services, as the
  reference does with `HandlerContext`. Services take dependencies as arguments
  so they are testable without an Obsidian runtime.
- **Composition**: one registration function per module, composed in exactly one
  place. Adding a feature should be one line there.
- **Types**: no `any`. Use `unknown` and narrow at the boundary. Give every
  unstable Obsidian internal an explicit local interface instead of casting.
- **Secrets**: never persist a secret in plaintext via `saveData()`. Either keep
  it out of settings or encrypt it.
- **Paths**: every caller-supplied path goes through `normalizePath` plus the
  traversal and `.obsidian` deny policy before touching a vault API.
- **Naming**: PascalCase classes, camelCase functions, kebab-case files,
  singular feature directory names.

## Key Files

- `AGENTS.md` — orientation, hard rules, reference-project policy, done gate
- `docs/api-contract.md` — endpoints, envelope, error codes, limits
- `docs/architecture.md` — the one-core-two-adapters rule
- `docs/write-model.md` — plan/apply/undo semantics
- `docs/security.md` — scopes and defaults
- `docs/compatibility.md` — rules for using `../obsidian-api`
- `../obsidian-api/obsidian-api-audit-report-2026-09-22.md` — the NO-GO audit;
  read it before proposing any design that "the old one already does"
- `manifest.json`, `package.json` — to be created; keep versions in sync

## Maintenance Tasks

`Taskfile.yml` is the only interface. Run `task contracts:list` to see the
surface; never invoke `npm` or `git` directly. The contracts that exist today:

- `task contract:lint` — checks the contract surface itself: hook and script
  syntax, hook delegation, required Taskfile contracts, `package.json` wiring,
  the skills table, and the build phase.
- `task docs:check` — every `docs/*.md` is indexed by `docs/README.md`,
  `SUMMARY.md`, and `AGENTS.md`, and every reference resolves. Run this after
  any documentation change.
- `task verify` — the full local gate, and the precondition for committing.
- `task git:stage` / `task git:commit` / `task git:push` — the only supported
  Git path.
- `task secrets:staged` / `task secrets:history` — the secret scans.
- `task hooks:install` — reinstall Husky after a fresh clone.
- `task deps:node` — `npm ci` for the locked tooling dependencies.

Contracts that arrive with the scaffold: `task typecheck`, `task lint`,
`task test`, `task build`, and `task check`. Each is a thin wrapper over the
matching `package.json` script, so those scripts must exist once `src/` does.
`task contract:lint` fails if `src/` exists while any is missing, which is what
stops the gate from being quietly skipped.

**Scaffolding requirements**

- `typecheck` must be `tsc --noEmit` and must be clean. Its absence is
  release-gate failure #1 in the reference audit, where 10 type errors shipped
  silently because esbuild transpiles regardless.
- `build` is esbuild in production mode; `dev` is an esbuild watch with no HMR
  into Obsidian.
- `version` must sync `manifest.json` and `versions.json` from the package
  version.
- Keep `package.json` free of runtime `dependencies` until the HTTP server, MCP
  SDK, and auth scheme are decided. `contract:lint` enforces this.

**Version and manifest rules**

- `package.json`, `manifest.json`, and `versions.json` must agree. Never reuse
  an already-tagged version.
- Set `minAppVersion` to the real floor for every Obsidian API you call, and
  verify it. The reference declares `1.0.0` while calling APIs that need much
  later versions.
- Pin `obsidian` to a real version rather than `latest`.
- Surface bind failures loudly. A port clash must not leave the plugin looking
  loaded with no server.

**Definition of done**

Run `task verify`, and `task check` once `src/` exists. Then confirm: new
endpoints and tools have contract tests, toggle state is reflected in
`GET /v1/capabilities` and covered by a test, errors are typed and leak nothing
internal, truncation and index freshness are visible in responses, and `docs/`
reflects any behavior change.
