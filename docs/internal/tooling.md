# Tooling

The build, test, and contract toolchain, and why each piece is pinned the way it
is. Reach the repository through `Taskfile.yml`; this document explains what the
contracts run, not how to bypass them.

## Runtime dependencies

Five, all recorded in [open-decisions.md](open-decisions.md):

| Package | Role |
| --- | --- |
| `hono` | HTTP framework |
| `@hono/node-server` | Node listener for Hono |
| `zod` | The schema language |
| `@hono/zod-openapi` | Route definition, runtime validation, generated document |

Properties are read with Obsidian's own YAML functions, so no package for that ships. The tests use `yaml`, which is what Obsidian
uses inside.

`@hono/zod-openapi` is the reason the contract is durable. Defining a route once
as a schema produces the runtime validation, the handler's types, and the OpenAPI
document — so a route cannot exist without a schema and the document cannot
disagree with the code. `@hono/zod-validator` arrives transitively.

`task contract:lint` fails if `package.json` gains a runtime dependency that is
not recorded in `open-decisions.md`. The decision cannot be made silently. A
runtime dependency is added with `task deps:add PACKAGES='…'` and a development
dependency with `task deps:add-dev PACKAGES='…'`, because `deps:node` installs
from the lockfile and cannot update it; the runtime case additionally needs a
settled row in [open-decisions.md](open-decisions.md) before the check passes.

Hono ships a CJS build, so the esbuild CJS output is unaffected.

### Bundle size

| Measurement | Bytes | KB |
| --- | --- | --- |
| Production `main.js` today | 6,908 | 6.7 |
| The runtime stack once inlined | 577,691 | 564.2 |

The first row is `wc -c main.js` after `task build`. It is 6.7 KB because
nothing in `src/` imports these packages yet — the HTTP adapter does not exist.
The second row is the same esbuild options applied to an entry point that uses
`zod`, `@hono/zod-openapi`, `@hono/node-server`, and `js-yaml`, since removed, the way the
adapter will, minus an empty-entry baseline. A plugin that imports them lands
near 571 KB.

That is the cost of generating the contract, and it is paid in full. Obsidian
loads `main.js` and nothing else, so a plugin cannot resolve a package from
`node_modules` at runtime — every dependency is inlined. Tree-shaking removes
almost none of it, because these libraries are reflection-based: `zod` derives
its behaviour from tagged calls at runtime, and the generator walks schema
objects rather than importing them. `@hono/zod-openapi` with `zod` accounts for
511 KB of the 564 KB, and the bare `zod` entry carries every error-message
locale. `hono` is 19 KB.

Hand-writing the generation to avoid those bytes was already rejected in
[open-decisions.md](open-decisions.md): a declared-but-absent contract is worse
than none. The bytes buy a document that cannot drift from the routes.

## Build

| Concern | Choice | Reason |
| --- | --- | --- |
| Language | TypeScript, `strict` | The reference shipped 10 type errors that esbuild transpiled silently |
| Compiler | TypeScript 7 checks the types, TypeScript 6 stays for lint | `typescript-eslint` still needs the API of version 6. `tsc` is 7 (`@typescript/native`), `typescript` is 6 (`@typescript/typescript6`) |
| Bundler | esbuild to CJS `main.js` | Obsidian loads `main.js` as CommonJS |
| Output | `main.js`, git-ignored | Required by the plugin layout, and never committed |
| Types | `obsidian` pinned to `1.13.1` | `latest` makes a build unreproducible |

`tsconfig.json` is stricter than the official sample: `noImplicitOverride`,
`noUncheckedIndexedAccess`, and `exactOptionalPropertyTypes` are on.
`noUncheckedIndexedAccess` matters most here, because this codebase parses
untrusted JSON and paths where an out-of-range index is a real bug.

`typecheck` is a separate contract **and** runs inside `build`. That duplication
is deliberate: `build` on its own must never produce a bundle from code that does
not type-check.

## Minimum Obsidian version

`minAppVersion` is `1.15.1`, because older versions slow the timers of a window nobody sees to once a second. A Dataview query then
missed what was just written. Those queries were dropped the same day, and the floor was left where it is.
Measured on 2027-01-02: 1.15.0 still does it, 1.15.1 does not. The API calls alone need `1.13.0`, for the declarative settings. That part is
enforced rather than documented:

- `obsidianmd/no-unsupported-api` compares every Obsidian API call against
  `minAppVersion` and fails on a mismatch.
- `obsidianmd/settings-tab/require-display` fails when a `PluginSettingTab`
  cannot render on the declared floor.

**The first rule has a hole, and it is not a small one.** That rule skips any
symbol with no `@since` tag, because it has no version to compare against.
Three APIs this project depends on carry no tag at all: `normalizePath`,
`prepareSimpleSearch`, and `metadataCache.resolvedLinks`. So the guarantee that
the linter will tell you when to raise `minAppVersion` **does not hold for those
three**, and `normalizePath` is load-bearing for path security.

The floors for untagged APIs are therefore recorded here by hand and checked by
reading, not by the toolchain:

| API | Since | Source |
| --- | --- | --- |
| `normalizePath` | untagged; predates 1.0 | no `@since` in the `.d.ts` |
| `prepareSimpleSearch` | untagged; predates 1.0 | no `@since` in the `.d.ts` |
| `metadataCache.resolvedLinks` | untagged; predates 1.0 | no `@since` in the `.d.ts` |

When a new Obsidian API is introduced, check whether it carries an `@since` tag
before assuming the linter covers it. An untagged API needs a row in this table
and a manual floor decision.

The imperative `display()` style and the declarative definitions are mutually
exclusive — rendering both duplicates every row — so the declarative API was
chosen and the floor raised with it.

API floors for the rest of the surface, for reference:

| API | Since |
| --- | --- |
| `Plugin`, `PluginSettingTab`, `Setting`, `Notice`, `addCommand`, `registerEvent` | 0.x |
| `Vault.process` | 1.1.0 |
| `FileManager.processFrontMatter` | 1.4.4 |
| Declarative settings | 1.13.0 |

Raise `minAppVersion` and `versions.json` in the same change that introduces a
newer API. The linter will tell you when you must — for APIs that carry an
`@since` tag. The three this project uses that do not are listed above and need a
manual decision.

### Why `isDesktopOnly` is `true`, and what would have to change

`manifest.json` sets `isDesktopOnly: true`, which is correct, but the reason is not
obvious from the code and is worth stating once.

The obvious candidate is `src/adapters/http/listener.ts`, which imports `node:net`
and binds a TCP socket. That is genuinely desktop-only. It is **not** the binding
constraint.

The binding constraint is **`node:crypto` in `src/core/vault/revision.ts`**. A hash
function inside the application core is the least expected place to spend a
platform, which is why it went unrecorded: the guidance about avoiding Node APIs
reads as being about the adapter layer, and `revisionOf` sits in `core/` beside pure
functions.

Mobile is therefore foreclosed by a single import, and undoing it is not a one-line
change. Web Crypto's `crypto.subtle.digest` is the right primitive on mobile, and
it is **asynchronous** — which would make `revisionOf` asynchronous, and that is far
larger than it sounds. Revisions are read synchronously throughout, and
`AGENTS.md` makes content-derived revisions synchronous precisely so that
read-your-writes holds: a caller must see its own writes, and a cache invalidated
behind an `await` is the failure the whole design avoids.

So the options are to accept desktop-only, or to replace the digest with a
synchronous pure-JS hash — which weakens the collision resistance a content
revision depends on and is slower on large files. Neither is casual.

## Lint

`eslint.config.mts` with `eslint-plugin-obsidianmd`'s recommended config, which
encodes the official plugin review guidelines as rules: no global `app`,
`registerEvent` for cleanup, `vault.process` over read-modify-write, no
`innerHTML`, sentence case, `setHeading()` over raw heading elements, no
hardcoded styling.

Do not disable a rule to make a build pass. Fix the code.

**Path normalisation is not lint-enforced.** The plugin guidelines tell authors
to call `normalizePath` on caller-supplied paths, but the lint plugin has no
rule for it, so nothing here checks path policy. It is enforced by
`src/core/vault/paths.ts` and its parity table in
[paths.test.ts](../../tests/unit/paths.test.ts) instead — deliberately, because
everything under `src/core/` imports nothing from `obsidian` and therefore
cannot call Obsidian's `normalizePath` at all. See the module comment in
`paths.ts` for why that trade was taken and what pays for it.

## Test

Vitest over `tests/**/*.test.ts`. Tests import from `src/` and never import
`obsidian`, which is what keeps the core testable without a runtime.

## Structure

`architecture/structure.json` is generated by `scripts/check-boundaries.py` from
`src/` and compared byte-for-byte by `architecture:spec:check`. The same move
`api/openapi.json` makes for the HTTP contract, applied to the module graph: the
layering invariants in `docs/internal/architecture.md` were prose for a long time, and the
source layout drifted while every cited path still resolved. A schematic of
planned directories cannot break, so nothing reported the drift.

What the gate checks:

| Check | Catches |
| --- | --- |
| Core imports no other layer | The dependency-inversion rule, as a fact |
| A feature imports no other feature | Cross-feature work routed through `core/` |
| `obsidian` imported only by `integrations/` and the plugin edge | An Obsidian API call reaching the core, which is what would make it untestable without a runtime |
| A route imports no other route but three named siblings | The request-lifecycle flowchart, with the exceptions as a to-do list |
| Every internal specifier resolves | A broken edge, which is not an external dependency |
| The cycle set matches `KNOWN_CYCLES` | A new cycle, and a stale declaration that would hide the next one |

### Why these rules live in Python and not in ESLint

The obvious home for import-boundary rules is `no-restricted-imports`, and it was the plan
before the first version shipped. It was replaced, deliberately, for three reasons.

**One home per graph.** The cycle baseline and the layering rules describe the same import
graph. In ESLint they would live in `eslint.config.mts`; here they live in the same Python file,
so the route-sibling allowlist and `KNOWN_CYCLES` cannot drift apart — and both are places where
a stale entry is worse than no entry, because the checker fails on a stale one in either
direction.

**Contract tooling stays standard-library only.** `AGENTS.md` requires it, so the checker adds
no dependency and needs no lockfile change to stay honest.

**The gate that matters already runs.** A layering violation fails `verify:commit`, which is the
pre-commit hook. That is the guarantee that stops one landing.

**The cost, stated plainly:** a violation shows nothing in an editor and nothing under `task lint`
— it is caught at commit time rather than while writing. Two rules were fixed; four remain and
all four are green. If editor feedback is ever wanted, the fix is to have ESLint *read* the
allowlist from `check-boundaries.py` rather than to restate it, because a restated list is a
second thing to edit.

`architecture:spec:check` runs in the **fast tier**. It is standard-library Python
over the source tree, so it costs milliseconds, and a layering violation is cheap
to introduce and expensive to find later — an import reaching from `core/` into
`adapters/` typechecks, lints, and passes every test.

### Why the size threshold counts code lines

The artifact records each file's code lines with comments and blank lines
excluded, and flags anything over 300. Excluding comments is the whole point.
Fifty-four percent of `src/` is comment or blank line, and that density is
deliberate: it is why `paths.ts` records why it reimplements `normalizePath`, and
why `core/runtime.ts` explains why the revision counter starts at 1 rather than 0.
A threshold that counted those lines would measure documentation quality and would
flag the repository's best modules first.

The threshold is **reported, not enforced**. Nothing fails on file size yet,
because the number needs calibrating against real decomposition work first — the
Obsidian sample plugin's guidance of "over ~200-300 lines, consider splitting" is
a prompt to think, not a gate, and turning it into one before the eight current
violations are addressed would block every unrelated change.

Current state: 8 of 58 modules are over the threshold, the largest being
`src/contract/audit.ts` at 713 code lines.

## Contract generation

`api/openapi.json` is generated from the routes and is never hand-edited. Three
moving parts, each owning exactly one concern:

| Piece | Owns |
| --- | --- |
| `src/adapters/http/app.ts` | The `OpenAPIHono` instance and the injected-service seam. Zero routes while there are none, so the first real route is what proves the pipeline |
| `src/contract/document.ts` | `buildOpenApiDocument()`. Reads no clock, no environment, and no vault |
| `src/contract/main.ts` | argv, `node:fs`, and the exit code — the only part that touches a process |
| `tools/openapi-spec.mjs` | Bundles `main.ts` with esbuild into `os.tmpdir()`, runs it, and removes the workspace in a `finally` |

esbuild rather than `tsx` or `jiti` because it is already the bundler and already
resolves TypeScript's `.js` specifiers; a loader would add a dependency to save a
dozen lines. The bundle is *executed* rather than imported, so the exit code and
the report are exercised the way a caller meets them, and so the runner shares no
module state with the code it drives.

**The document is byte-stable, and that is the property everything else rests
on.** `api:spec:check` regenerates and compares bytes, so a timestamp, a generated
id, or a key ordered by insertion rather than by name would fail the gate on every
run for no reason. Three things hold it up: nothing reads ambient state;
`sortComponents: 'alphabetically'` orders `components` by name so the output
depends on the *set* of components rather than on module evaluation order; and
`info.version` is `API_VERSION` from `src/types.ts` rather than a literal.

Nothing post-processes the generator's output either. A key stripper or a
re-printer would be a second definition of the artifact that the staleness check
does not compare, which is the drift the check exists to prevent. For the same
reason the document must include **every** route regardless of toggle state: it
describes the contract, not one deployment, or `FEATURE_DISABLED` would be
replaced by a route that appears not to exist.

`api/openapi.json` ships with `paths: {}` and one trailing newline. It is a
committed artifact and the baseline that `contract:check` compares breaking
changes against, so it moves only when the contract does.

## Contracts

The durable gate. Checkers are standard-library Python and add no dependency.

| Contract | Enforces |
| --- | --- |
| `contract:lint` | Hook delegation, thin scripts, required contracts, documented dependencies, skills table matches disk, build phase complete, mock harness is imported |
| `contract:check` | Every route has a schema, generated document is not stale, no breaking change since `HEAD`, error codes and scopes exist |
| `api:spec` | Regenerate `api/openapi.json` from the routes |
| `api:spec:check` | The committed document is byte-identical to what the routes generate |
| `architecture:spec` | Regenerate `architecture/structure.json` from `src/` |
| `architecture:spec:check` | The layering invariants hold, no new import cycle, the structure artifact is current |
| `docs:check` | Every document indexed in all three places, every reference resolves, every backticked `src/`, `scripts/`, and `.githooks/` path exists |
| `manifest:check` | Manifest structure, version agreement, `main.js` never committed |
| `deps:add`, `deps:add-dev` | A runtime or development dependency enters the lockfile only through a contract, never a raw `npm` call |
| `deps:update` | Every dependency moves to the newest version its range allows, for security fixes |
| `git:stage`, `git:stage-paths` | Staging goes through a contract; the second stages one path set so a commit can be reviewed while unrelated work is in the tree |
| `secrets:staged`, `secrets:history` | Obvious credential patterns, values never printed |

`contract:check` deliberately does not re-check **Obsidian API version**
compatibility — that is `minAppVersion`, owned by `manifest:check` and the
`obsidianmd/no-unsupported-api` lint rule — and duplicating it would give two
places to update. It *does* compare the published API version, because that is the
contract: a changed `info.version` skips the breaking-change comparison and says
so, with both versions named. See [testing.md](testing.md), "Generated-document
tests".

`api:spec:check` is byte-identical to check 2 of `contract:check`, reached through
the same function, so `task verify` runs only the auditor. Keep `api:spec:check`
as a contract because it is the fast answer to one question, and it stays pinned
in `REQUIRED_TASKS`.

### Maintaining the surface

Any new repository capability belongs in `Taskfile.yml` as a contract, wired into
`task verify` if it gates a change, and registered in `REQUIRED_TASKS` if it is
one the repository promises to keep. `task contracts:list` should read as the
complete list of what the repository can do.

## Skills

The `obsidian-*` skills in `.agent/skills/` are copies from the MIT-licensed package `@davidvkimball/obsidian-dev-skills`,
edited here. The package is not a dependency: on every install it overwrote these files and the table in `AGENTS.md`.
The `hono` and `hono-jsx` skills are copies from the MIT-licensed [honojs/skills](https://github.com/honojs/skills). Both licenses are
beside the skills.

## CI

`.github/workflows/ci.yml` runs the same contracts on every pull request and every push to `main`. The job `verify` runs them: secret
scan, commit messages, contracts and types, the API contract against the version before the change, lint, build, tests.
Quick checks come first, so a small mistake fails early.

- On a pull request it also checks the title, with its number behind it, through `task commit:title`: a squash merge puts exactly
  that on `main`. Correcting the title starts a new run. Dependabot is left out, as it is for commit messages.
- A push that only changes `docs/internal/handoffs/`, `docs/internal/plans/`, or `docs/internal/research/` starts no run.
- Actions are pinned to a commit. Renovate (`renovate.json`) proposes updates once a week, and security fixes at any time, but
  never for `obsidian`, which follows `minAppVersion`. Its `betterleaks` update also needs the new checksum in `ci.yml`, by hand.
- The job `renovate` runs Renovate on the change without letting it change anything (`task renovate:check`), and fails when it
  cannot read its config or the dependencies. Both jobs must pass before a merge.
- Secrets are found by [Betterleaks](https://github.com/betterleaks/betterleaks), version 2, in the hooks and in CI, with the values hidden.
  A reviewed false positive gets one line in `.betterleaksignore`: the hash of its value, from `betterleaks fingerprint`. Never
  add `-v` to a scan: it sends what it finds to the providers to see whether it works.
- It runs on Linux only. The checks in a real Obsidian (`task e2e:check`) need macOS and run by hand. The
  tests of the script that resets its vault are skipped there, and run in `task verify` on a Mac.

## Versioning

To release a version:

1. `task version:bump VERSION=0.2.0`, and add a `## 0.2.0` heading with what changed to `CHANGELOG.md`.
2. Commit, push, and wait for CI.
3. `task release` starts `.github/workflows/release.yml`. It runs all of CI again, then builds, tags the commit with the
   version, without a "v" because Obsidian looks for it that way, and attaches `main.js`, `manifest.json`, and
   `styles.css`. A version can only be released once.

The build adds the license texts of the bundled packages to `main.js`, because that is the only code file users get.

`version-bump.mjs` runs from the `version` lifecycle hook. It sets
`manifest.version` from the package version and records the `minAppVersion` for
that version in `versions.json`, but only if the version is new — an existing
entry is never silently rewritten. `manifest:check` fails if the three files
disagree, which catches a partially applied bump.
