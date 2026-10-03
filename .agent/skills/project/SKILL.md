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
- **Status**: scaffolded and documented. `manifest.json`, the toolchain, the
  toggle registry, the capability report, and the core primitives exist. The
  HTTP adapter, MCP adapter, vault services, and `src/integrations/` do not.
  Phase 1 is the core read path; see `docs/roadmap.md`.
- **Stack**: TypeScript `strict` with `noUncheckedIndexedAccess` and
  `exactOptionalPropertyTypes`, esbuild emitting CJS `main.js`, vitest, and eslint
  with `eslint-plugin-obsidianmd`. Details in `docs/tooling.md`.
- **Runtime dependencies**: `hono`, `@hono/node-server`, `zod`,
  `@hono/zod-openapi`, `js-yaml`. All recorded in `docs/open-decisions.md`;
  `contract:lint` fails on an unrecorded one. Inlining them is the cost of a
  generated contract; see `docs/tooling.md`.
- **Minimum Obsidian version**: `1.13.0`, because the settings tab uses the
  declarative settings API. Enforced by the `obsidianmd/no-unsupported-api` and
  `require-display` lint rules, not by convention.
- **Key directories**: `src/` (plugin source), `tests/` (test suite), `docs/`
  (the spec), `scripts/` (contract checkers), `.agent/skills/` (this skill set).

## Load-bearing design decisions

Do not re-litigate these without a reason; each is recorded with its reasoning in
`docs/open-decisions.md`.

- **Contract before code.** Routes are defined once as Zod schemas; the OpenAPI
  document is generated from them. Never hand-write or hand-edit a spec.
- **Core + N features.** A small always-on core, plus toggleable features that all
  default off. See AGENTS.md.
- **Query-parameter addressing for vault paths.** `GET /v1/note?path=…`. Not a
  path segment: vault paths are multi-segment and this is the only form
  unambiguous in Hono, OpenAPI, Postman, and Bruno alike.
- **`properties`, not `frontmatter`.** Obsidian's own term.
- **Search split by path**, not by a `mode` parameter, so the URL guarantees
  what the caller gets.
- **Metadata cache is an index and graph store, never a source of truth for
  content.** Note reads parse structure from the bytes they return.
- **Optimistic concurrency, not locks.** See `docs/concurrency.md`.
- **One plugin, two adapters.** Not two plugins; a second plugin would drift.
- **Auth, limits, and the journal live in core**, keyed on `credential_id`, so a
  client cannot escape its budget by switching transports.
- **No token issuance endpoint and no admin token.** The settings UI mints;
  credential management is a local UI capability, not an API operation.
- **The API is a substrate, not a governance engine.** No knowledge ids, no
  evidence tables, no publication state. An existing rules layer is a consumer.
  See `docs/architecture.md` for the `prepare` seam.

## Target source layout

The scaffold established this shape. Extend it rather than inventing a new one.

```text
src/
  main.ts              plugin entry, lifecycle, settings, commands
  settings.ts          declarative settings tab (Obsidian 1.13.0+)
  toggles.ts           the typed feature-toggle registry (imports nothing)
  types.ts             error codes, ApiError, envelope types, settings shape
  core/                the only place with vault, search, and write logic
    envelope.ts        the shared success/error envelope
    dependencies.ts    the DependencyProbe port and DependencyStatus
    capabilities/      the capability report behind GET /v1/capabilities
    features/          the feature gate — toggle enforcement lives here
    vault/             read, write, revisions, path policy        [planned]
    search/            semantic adapter, lexical fallback         [planned]
    context/           context assembly and budgets               [planned]
    changes/           plan / apply / verify / undo, audit        [planned]
  features/            one directory per toggleable feature      [planned]
    <feature>/
      service.ts       feature logic, gated by its own toggle
  adapters/
    http/              routes, auth, envelope, error mapping      [planned]
    mcp/               tool definitions and argument mapping     [planned]
  integrations/        the only place that may import `obsidian`   [exists]
                       obsidian-path.ts; adapters for Smart
                       Connections, Templater, Dataview follow
tests/
  contract/            API and MCP contract tests                 [planned]
  unit/                registry, gate, and capability tests       [exists]
```

**Layering invariants** — enforce these, they are what keep HTTP and MCP honest:

- `core/` never imports from `adapters/`.
- `features/<f>/service.ts` never imports another feature. Cross-feature work
  goes through `core/`.
- Only `integrations/` touches `app.plugins.*` or `app.internalPlugins.*`.
  The core declares the `DependencyProbe` port; `integrations/` implements it.
- The toggle check lives in the feature service, so both adapters inherit it
  rather than each re-implementing it.
- `src/toggles.ts`, `src/types.ts`, and everything under `src/core/` import
  nothing from `obsidian`, which is what makes them testable without a runtime.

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
- `task manifest:check` — manifest structure, semver shape, agreement between
  `package.json` / `manifest.json` / `versions.json`, and that `main.js` is
  never committed.
- `task deps:node` — `npm ci` for the locked tooling dependencies.
- `task deps:add` / `task deps:add-dev` — the only path to a raw `npm install`.
  A runtime dependency additionally needs a settled row in
  `docs/open-decisions.md`, which `contract:lint` enforces.
- `task typecheck` / `task lint` / `task test` / `task build` / `task check` —
  the plugin gate. `task check` is all four in order.
- `task dev` — esbuild watch, no HMR into Obsidian. Reload the plugin manually.
- `task verify` — the full local gate, and the precondition for committing.
- `task git:stage` / `task git:commit` / `task git:push` — the only supported
  Git path. `task git:stage-paths PATHS='…'` stages one path set when unrelated
  work is in the tree.
- `task secrets:staged` / `task secrets:history` — the secret scans.
- `task hooks:install` — reinstall Husky after a fresh clone.

**Toolchain requirements**

- `typecheck` is `tsc --noEmit` and must be clean. Its absence is release-gate
  failure #1 in the reference audit, where 10 type errors shipped silently
  because esbuild transpiles regardless. `build` runs `tsc --noEmit` again on
  purpose, so a bundle can never be produced from code that does not type-check.
- `lint` uses `eslint-plugin-obsidianmd`, which encodes the official plugin
  review guidelines as rules. Do not disable its rules to make a build pass;
  fix the code.
- `version-bump.mjs` syncs `manifest.json` and `versions.json` from the package
  version, and never rewrites an existing `versions.json` entry.
- Keep every runtime dependency recorded in `docs/open-decisions.md`.
  `contract:lint` fails on an unrecorded one, so the decision cannot be made
  silently.

**Version and manifest rules**

- `package.json`, `manifest.json`, and `versions.json` must agree.
  `manifest:check` fails otherwise. Never reuse an already-tagged version.
- Raise `minAppVersion` in the same change that introduces a newer Obsidian API.
  The `obsidianmd/no-unsupported-api` lint rule will tell you when you must, for
  APIs carrying an `@since` tag; `normalizePath`, `prepareSimpleSearch` and
  `metadataCache.resolvedLinks` carry none, so their floors are recorded by hand
  in `docs/tooling.md`.
- `obsidian` is pinned to an exact version, never `latest`, so a build is
  reproducible.
- Surface bind failures loudly. A port clash must not leave the plugin looking
  loaded with no server.

**Definition of done**

Run `task verify` and `task check`. Then confirm: new endpoints and tools have
contract tests, toggle state is reflected in `GET /v1/capabilities` and covered by
a test, errors are typed and leak nothing internal, truncation and index
freshness are visible in responses, `minAppVersion` was raised if needed, and
`docs/` reflects any behavior change.
