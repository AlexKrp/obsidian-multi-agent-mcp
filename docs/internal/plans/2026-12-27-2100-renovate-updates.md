# Renovate updates

Everything the Dependency Dashboard (issue 21) offered on 2026-12-27, in the order to do it. **Status: in work since 2026-12-27.**
Each step is its own branch and pull request, needs `verify` and `renovate` green, and is merged only after the user agrees.

## What was tried

Each group was installed in a throwaway copy on macOS (Intel) with Node 22.19. Tests are the 1,696 of the normal suite.

| Group | Types | Lint | Tests | Finding |
|---|---|---|---|---|
| Small updates and exact versions | pass | pass | pass | Builds too |
| Vitest 5.1.2 | pass | not run | pass | Only with a new lockfile: with the old one npm leaves out rolldown's native file |
| ESLint 10.17, `eslint-plugin-obsidianmd` 0.6 | pass | 1 error | not run | Installs only with a new lockfile. Error: unused value in `tests/unit/body.test.ts:49` |
| Hono 5.0.6, `@hono/zod-openapi` 1.7 | pass | not run | pass | `openapi.json` and `mcp-tools.json` do not change |
| js-yaml 5.6.1 | 2 errors | not run | not run | `DEFAULT_SCHEMA` and `Type` are gone, `markdown.ts` uses both |
| TypeScript 7.1.2 | 2 errors | cannot run | not run | `typescript-eslint` 8.77 allows only TypeScript below 6.1 |
| Ubuntu 26.04 in CI | | | | Not tried, it only shows on GitHub |

## Decisions

- **Two pull requests:** everything that only touches tools and small updates together, and Hono 5 alone, because it changes how the
  plugin runs.
- **js-yaml 5 and TypeScript 7 are planned here and held back in `renovate.json`** (the user, 2026-12-27). R-6 and "Later" say what
  each one needs. The rule goes away in the pull request that does the work.
- **Node stays on 22 until Obsidian itself moves to a newer major version.** Look at it when `minAppVersion` is raised.
- **js-yaml: keep what a note means, change only the library.** Default rules moved from YAML 1.1 to 1.2, and this code decides
  what agents read and what is written to notes. `YAML11_SCHEMA` is the start, with the two rules of today put back.
- **TypeScript 7 waits** for a `typescript-eslint` that allows it.

## Tasks

| Id | What | Check | State |
|---|---|---|---|
| R-0 | Merge PR 20: the required Renovate check, the Node rule, no approval step | The next Renovate run drops Node 26 from issue 21 and "Pending Approval" is gone. If not, look at the settings on developer.mend.io | done: Node 26 is gone. The approval step stays, it is not set by this repository |
| R-1 | Small updates and exact versions of all packages, and Node 22.24 in the workflows. `@hono/zod-openapi` 1.7 goes in here | `task verify` | done |
| R-2 | Vitest 5 and its coverage package, with a new lockfile | Same number of tests as before, on the Mac and in CI | done |
| R-3 | ESLint 10, `@eslint/js` 10, `eslint-plugin-obsidianmd` 0.6, with a new lockfile. Fix the one error. The 18 warnings stay: unused imports and style | `task lint`, `task verify` | done |
| R-4 | Ubuntu 26.04 in `ci.yml` and `release.yml` | Both CI jobs. The release workflow is only proven by the next release | done |
| R-5 | Hono 5. Read the places its guide names: a thrown value that is not an `Error`, `c.req.query()`, `c.req.json()`, `c.json(undefined)`, and `*` in routes. Update the copied `hono` skill if it is wrong for 5 | `task contract:check`, `task e2e:check` on Obsidian 1.13.4 and the newest, `task e2e:load` with 5 agents over MCP | done |
| R-6a | js-yaml, before the update: tests that pin today's results for dates, `yes`/`no`, octal and `1_000` numbers, `85310e5`, `<<`, `!!set`, `!!omap`, keys that are lists, an empty block, and text that needs quotes when written | They pass with js-yaml 4 | dropped: Obsidian's own `parseYaml` replaced js-yaml |
| R-6b | js-yaml 5: new tags in `markdown.ts`, `dump` in `operations.ts`, the test mock, and an empty block, which now throws. Every load error must still end in the `unparseable` warning | The tests of R-6a unchanged, `task e2e:check` | dropped: Obsidian's own `parseYaml` replaced js-yaml |
| R-7 | Rules in `renovate.json` that hold TypeScript below 6.1 and js-yaml below 5, with the reason beside each | `task renovate:check`, both gone from issue 21 | done |
| R-8 | Release 0.3.1 with R-1 and R-5: they change `main.js`. Changelog, then the release workflow | All runs on the commit green, the published files equal a fresh build | open |

R-2, R-3, and R-4 change nothing in the plugin. R-5 and R-6 do, so they get the checks in real Obsidian. R-1 only moves one helper inside `main.js`, so its
check there comes with R-5.

## Hono 5 in real Obsidian, 2026-12-27

- No code had to change: this code uses nothing that the guide removes. The API documents are the same.
- `task e2e:check` passes on 1.16.2 and on 1.13.4, and the load test with 5 agents over MCP on 1.16.2.
- The same load on 1.13.4 (25 s each): the first run had one freeze of 1,023 ms, on a busy Mac. The next five had none, and neither
  had two with Hono 4. Text search took 315 to 326 ms at p95, against 325 and 332. Later that day the cause turned out to be
  the order: the load test right after `e2e:check` in one session freezes once, with Hono 4 as well. See the known issues.
- **npm trap:** changing one package with `npm install` dropped the native files of rolldown and lightningcss for every platform from
  the lockfile. Remove `node_modules` and `package-lock.json` first, then install, and compare the package lists.

## Risks

- **R-6 is the only one that could change notes**, which is why it waits. A wrong rule could read a value differently or write it without quotes. If a test
  of R-6a cannot be kept, stop and ask the user, and stay on js-yaml 4 until then.
- **R-5:** the guide asks for Node 22.12. Our copy is bundled, so the older Node inside Obsidian 1.13.4 should do, but only the
  check in that version proves it.
- A new lockfile also moves packages that no pull request names. `npm audit` and the full gate run on it.

## Later

Done on 2027-01-01: **TypeScript 7.1.2 checks the types, and TypeScript 6 stays installed for lint.** `typescript-eslint` 8.79 can take its types
from 7, but still needs 6 beside it, and that mode refuses `allowDefaultProject` and `extraFileExtensions`, which `eslint.config.mts` uses. The rule of
R-7 now holds TypeScript below 7.2, the newest that `typescript-eslint` allows. TypeScript 6 goes when
[typescript-eslint 13496](https://github.com/typescript-eslint/typescript-eslint/issues/13496) is done.
