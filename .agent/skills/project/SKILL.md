---
name: project
description: Project-specific architecture, maintenance tasks, and unique conventions for this repository. Load when performing project-wide maintenance or working with the core architecture.
---

# Project Context

Unique context for the Multi-Agent MCP repo: target layout, conventions,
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

- **Identity**: product `Multi-Agent MCP`, plugin display name
  `Multi-Agent MCP`, plugin ID `multi-agent-mcp`, MCP server
  `multi-agent-mcp`, API version `v1`. Never reuse the ID of the reference project.
- **Status**: The read path, sessions, and changes to notes are built and contract-tested. The HTTP
  adapter, `src/integrations/`, the vault and search services, the budget and
  rate-limit machinery, the change journal, the OpenAPI generator, and the
  contract auditor all exist. `src/adapters/mcp/` serves the MCP tools,
  reading and writing, by calling the same app in process. `src/features/` is still empty. See `docs/internal/roadmap.md` and
  `docs/internal/phase-1-tracker.md` for what is in flight; `docs/internal/phase-1-issues.md`
  records known divergences and what a structural review already settled.
- **Stack**: TypeScript `strict` with `noUncheckedIndexedAccess` and
  `exactOptionalPropertyTypes`, esbuild emitting CJS `main.js`, vitest, and eslint
  with `eslint-plugin-obsidianmd`. Details in `docs/internal/tooling.md`.
- **Runtime dependencies**: `hono`, `@hono/node-server`, `zod`,
  `@hono/zod-openapi`. All recorded in `docs/internal/open-decisions.md`;
  `contract:lint` fails on an unrecorded one. Inlining them is the cost of a
  generated contract; see `docs/internal/tooling.md`.
- **Minimum Obsidian version**: `1.15.1`, because older versions slow the timers of
  a window nobody sees. The API calls alone need `1.13.0`, which the
  `obsidianmd/no-unsupported-api` and `require-display` lint rules enforce.
- **Key directories**: `src/` (plugin source), `tests/` (test suite), `docs/internal/`
  (the spec), `scripts/` (contract checkers), `.agent/skills/` (this skill set).

## Load-bearing design decisions

Do not re-litigate these without a reason; each is recorded with its reasoning in
`docs/internal/open-decisions.md`.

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
- **Optimistic concurrency, not locks.** See `docs/internal/concurrency.md`.
- **One plugin, two adapters.** Not two plugins; a second plugin would drift.
- **Auth, limits, and the journal live in core**, keyed on `credential_id`, so a
  client cannot escape its budget by switching transports.
- **No token issuance endpoint and no admin token.** The settings UI mints;
  credential management is a local UI capability, not an API operation.
- **The API is a substrate, not a governance engine.** No knowledge ids, no
  evidence tables, no publication state. An existing rules layer is a consumer.
  See `docs/internal/architecture.md` for the `prepare` seam.

## Source layout

**Read `architecture/structure.json` for what exists.** It is generated from
`src/` by `scripts/check-boundaries.py` and regenerated and byte-compared by
`task architecture:spec:check`, so it cannot drift. Do not trust a hand-written
tree, including this one — an earlier version of this section listed eight
directories that do not exist and omitted four that do.

Why generated: a document that cites `src/core/vault/paths.ts` breaks when the
file is renamed, so somebody notices. A tree of *planned* directories never
breaks, because planned directories do not exist to break. **Staleness lives
exactly where there is no mechanical check.**

The shape, in words:

```text
src/
  main.ts, settings.ts   plugin lifecycle and the declarative settings tab
  toggles.ts             the typed feature-toggle registry
  types.ts               error codes, ApiError, envelope types
  core/                  the only place with vault, search, and budget logic
    budget.ts            accounting, and the byte-ceiling refusal
    envelope.ts          the shared success/error envelope
    limits.ts            published limits — imports nothing, deliberately
    ratelimit.ts, runtime.ts   per-credential and global concurrency
    journal.ts           the change journal
    cursor.ts            opaque pagination
    auth/                scopes; role credentials and sessions
    dependencies.ts      the DependencyProbe port
    capabilities/, features/   the capability report; toggle enforcement
    vault/, search/, context/  paths, revisions, markdown, scanning
    changes/             plan, apply, undo; the history itself is integrations/change-store.ts
  contract/              the OpenAPI generator and the contract auditor
  adapters/
    http/                routes, schemas, error mapping, listener
      routes/            one file per route, plus the registered siblings
      budget.ts          max_bytes, max_items, and the response-side budget
      search-schema.ts   search provenance, modes, providers, cursor
    mcp/                 /mcp: the tool table, and the endpoint over the HTTP app
  integrations/          the only place that may import `obsidian`
  features/              NOT BUILT — empty; one directory per toggleable feature
tests/
  contract/, unit/, mocks/, support/, fixtures/
```

Fifty-four percent of `src/` is comment and that density is an asset, not bloat:
it is why `core/vault/paths.ts` records why it reimplements `normalizePath` and
why `core/runtime.ts` explains why the revision counter starts at 1. **Those
module docstrings are the most current documentation in this repository**, because
they are written next to the code they describe. Prefer them over any prose
summary, including this file.

**Layering invariants** — `task architecture:spec:check` enforces all of these,
so they are facts rather than promises. It runs in the fast tier.

- `core/` imports nothing from `adapters/`, `integrations/`, `contract/`, or
  `features/`. Cross-feature work goes through `core/`.
- `features/<f>/service.ts` never imports another feature.
- Only `integrations/`, `main.ts`, and `settings.ts` may import `obsidian`.
  Everything else reaches Obsidian through a core port.
- A route imports no other route, except three named siblings in
  `check-boundaries.py`. Each exemption is a failure waiting to be resolved by a
  vertical move, not a permanent allowance.
- Every internal import specifier resolves to a real file.
- The set of import cycles matches a declared `KNOWN_CYCLES` baseline, so a new
  cycle fails and a removed one requires a deliberate edit.

A layering violation typechecks, lints, and passes every test. That is why the
check exists and why it is cheap enough to run on every commit.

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
  `docs/internal/api-contract.md`. Add a new code to that doc in the same change.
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
- `architecture/structure.json` — **generated** module graph, sizes, cycles
- `docs/internal/api-contract.md` — endpoints, envelope, error codes, limits
- `docs/internal/architecture.md` — the one-core-two-adapters rule and the source layout
- `docs/internal/phase-1-issues.md` — known divergences, and what review already settled
- `docs/internal/phase-1-tracker.md` — the atomic task ledger and its findings
- `docs/internal/write-model.md` — plan/apply/undo semantics
- `docs/internal/security.md` — scopes and defaults
- `docs/internal/compatibility.md` — rules for using `../obsidian-api`
- `manifest.json`, `package.json`, `versions.json` — exist, and `manifest:check`
  fails if they disagree

## Maintenance Tasks

`Taskfile.yml` is the only interface. Run `task contracts:list` to see the
surface; never invoke `npm` or `git` directly. The contracts that exist today:

- `task contract:lint` — checks the contract surface itself: hook and script
  syntax, hook delegation, required Taskfile contracts, `package.json` wiring,
  the skills table, and the build phase.
- `task docs:check` — every `docs/*.md` is indexed by `docs/internal/README.md`,
  `SUMMARY.md`, and `AGENTS.md`, and every reference resolves. Run this after
  any documentation change.
- `task manifest:check` — manifest structure, semver shape, agreement between
  `package.json` / `manifest.json` / `versions.json`, and that `main.js` is
  never committed.
- `task architecture:spec` / `task architecture:spec:check` — regenerate and
  verify `architecture/structure.json`, enforcing the layering invariants, the
  cycle baseline, and the `obsidian` quarantine. Run the check after any import
  change; run the spec when the artifact is legitimately stale.
- `task api:spec` / `task api:spec:check` — regenerate and byte-verify
  `api/openapi.json` from the routes. A schema move that changes the contract
  fails here rather than in review.
- `task contract:check` — every route has a schema, the generated document is
  not stale, no breaking change since `HEAD`, and every error code and scope it
  names exists. Subsumes `api:spec:check`.
- `task deps:node` — `npm ci` for the locked tooling dependencies.
- `task deps:add` / `task deps:add-dev` — the only path to a raw `npm install`.
  A runtime dependency additionally needs a settled row in
  `docs/internal/open-decisions.md`, which `contract:lint` enforces.
- `task typecheck` / `task lint` / `task test` / `task build` / `task check` —
  the plugin gate. `task check` is all four in order.
- `task e2e:up` / `e2e:down` / `e2e:status` / `e2e:reset` / `e2e:load` — the harness that
  runs the plugin in an isolated Obsidian against a test vault. The only way to
  observe behaviour that needs a real editor.
- `task dev` — esbuild watch, no HMR into Obsidian. Reload the plugin manually.
- `task verify` — the full local gate, and the precondition for committing.
- `task git:stage` / `task git:commit` / `task git:push` — the only supported
  Git path. `task git:stage-paths PATHS='…'` stages one path set when unrelated
  work is in the tree.
- `task secrets:staged` / `task secrets:history` — the secret scans.
- `task hooks:install` — turn on the hooks in `.githooks/`. `task deps:node` does it too.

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
- Keep every runtime dependency recorded in `docs/internal/open-decisions.md`.
  `contract:lint` fails on an unrecorded one, so the decision cannot be made
  silently.

**Version and manifest rules**

- `package.json`, `manifest.json`, and `versions.json` must agree.
  `manifest:check` fails otherwise. Never reuse an already-tagged version.
- Raise `minAppVersion` in the same change that introduces a newer Obsidian API.
  The `obsidianmd/no-unsupported-api` lint rule will tell you when you must, for
  APIs carrying an `@since` tag; `normalizePath`, `prepareSimpleSearch` and
  `metadataCache.resolvedLinks` carry none, so their floors are recorded by hand
  in `docs/internal/tooling.md`.
- `obsidian` is pinned to an exact version, never `latest`, so a build is
  reproducible.
- Surface bind failures loudly. A port clash must not leave the plugin looking
  loaded with no server.

**Definition of done**

Run `task verify` and `task check`. Then confirm: new endpoints and tools have
contract tests, toggle state is reflected in `GET /v1/capabilities` and covered by
a test, errors are typed and leak nothing internal, truncation and index
freshness are visible in responses, `minAppVersion` was raised if needed, and
`docs/internal/` reflects any behavior change.
