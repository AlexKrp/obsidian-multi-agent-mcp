# Tooling

The build, test, and contract toolchain, and why each piece is pinned the way it
is. Reach the repository through `Taskfile.yml` contracts; this document explains
what those contracts run, not how to bypass them.

## Build

| Concern | Choice | Reason |
|---|---|---|
| Language | TypeScript, `strict` | The reference shipped 10 type errors that esbuild transpiled silently. |
| Bundler | esbuild → CJS `main.js` | Obsidian loads `main.js` as CommonJS. The official sample's shape. |
| Output | `main.js` at the repository root | Required by the plugin layout, and git-ignored. |
| Types | `obsidian` pinned to `1.13.1` | `latest` makes a build unreproducible. |

`tsconfig.json` is stricter than the official sample: `noImplicitOverride`,
`noUncheckedIndexedAccess`, and `exactOptionalPropertyTypes` are on. The sample's
`noImplicitReturns`, `noFallthroughCasesInSwitch`, and `isolatedModules` are
kept. `noUncheckedIndexedAccess` is the one that matters most here — this codebase
parses untrusted JSON and paths, where an out-of-range index is a real bug
rather than a type nuisance.

`typecheck` is a separate contract *and* runs inside `build`. That is deliberate
duplication: `npm run build` on its own must never produce a bundle from code
that does not type-check.

## Minimum Obsidian version

`minAppVersion` is `1.13.0`, and it is enforced rather than documented:

- The `obsidianmd/no-unsupported-api` lint rule compares every Obsidian API call
  against `minAppVersion` and fails on a mismatch.
- The `obsidianmd/settings-tab/require-display` rule fails when a
  `PluginSettingTab` cannot render on the declared floor.

The floor is `1.13.0` because the settings tab uses the declarative settings API
(`getSettingDefinitions`, `getControlValue`, `setControlValue`, `update`), which
is `@since 1.13.0`. That API is what makes settings appear in Obsidian's settings
search. The imperative `display()` style and the declarative definitions are
mutually exclusive — rendering both duplicates every row — so the declarative API
was chosen and the floor raised with it.

API-level floor for the rest of the surface, for reference:

| API | Since |
|---|---|
| `Plugin`, `PluginSettingTab`, `Setting`, `Notice`, `addCommand`, `registerEvent` | 0.x |
| `Vault.process` | 0.9.7 |
| `FileManager.processFrontMatter` | 1.4.4 |
| `Plugin.settings` | declared on `Plugin` for plugin use |
| Declarative settings (`getSettingDefinitions` and friends) | 1.13.0 |

When a new API is introduced, raise `minAppVersion` and `versions.json` in the
same change. The linter will tell you when you have to.

## Lint

`eslint.config.mts` with `eslint-plugin-obsidianmd`'s recommended config, which
encodes the official plugin review guidelines as rules — no global `app`,
`registerEvent` for cleanup, `normalizePath` for caller-supplied paths,
`vault.process` over read-modify-write, no `innerHTML`, sentence case,
`setHeading()` over raw heading elements, and no hardcoded styling.

## Test

Vitest over `tests/**/*.test.ts`. Tests import from `src/` directly and never
import `obsidian`, which is what keeps the core testable without an Obsidian
runtime. The capability report, the toggle registry, and the feature gate are
pure functions or pure-data modules precisely so they can be tested this way.

Contract tests, not only unit tests, are required for endpoints and MCP tools
before a change is done.

## Contracts

`task contract:lint` and its neighbours are the durable gate. Three standard-library
Python checkers carry the rules that would otherwise rot:

| Contract | Enforces |
|---|---|
| `contract:lint` | Hooks delegate, scripts stay thin, required contracts exist, no runtime dependencies, skills table matches disk, build phase is complete |
| `docs:check` | Every `docs/*.md` is indexed by `docs/README.md`, `SUMMARY.md`, and `AGENTS.md`; every reference resolves |
| `manifest:check` | Manifest structure, version agreement across `package.json` / `manifest.json` / `versions.json`, and that `main.js` is never committed |

`manifest:check` deliberately does not re-check API compatibility. That is the
linter's job, and duplicating it would give two places to update.

## Versioning

`version-bump.mjs` runs from the `version` lifecycle hook. It sets
`manifest.version` from the package version and records the `minAppVersion` for
that version in `versions.json`, but only if the version is new — so an existing
entry is never silently rewritten. `manifest:check` fails if the three files
disagree, which catches a bump that was only partially applied.
