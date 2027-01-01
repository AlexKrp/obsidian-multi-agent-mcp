# Plan: every hint leads somewhere, and a refusal names everything

Goal: an agent that does exactly what a refusal says, and nothing else, gets its work done or ends at a person. And it needs one refusal, not five,
to learn what is wrong with its call.

**Status: agreed by the user on 2027-01-01, as a repair within `v1`. Built on the local branch. The user agreed to the release on 2027-01-02. The real vault and the article still wait for their yes.**

The measure is the user's article "Writing an agent-first API": rule 6, follow every hint to its end, and rule 7, ask for everything in the first
refusal. The other rules already hold, or the article changes and not the plugin, see [the article](#the-article).

It follows [the plan for conflicts](2027-01-01-2154-conflict-hints.md), on the same branch.

## The rule

**When `recovery` has a `tool`, that tool takes `parameters` as they are.** With `send_again_with` they replace fields of the call before. When the
agent has to correct its own call, or a person has to act, there is no `tool`, and `parameters` only describes.

One sentence for programs and agents, and one that a test can check. Today it is true for some hints and not for others.

## What is wrong

Seen on 2027-01-01 in a temporary test over MCP with a mock vault, which did what each refusal said. It is deleted. **Not** tried in real
Obsidian or with a real agent, and no agent is known to have been caught. "Read" means: read in the code or in an existing test, not run.

| # | Refusal | Where it leads | Weight |
| --- | --- | --- | --- |
| A | A session that only reads wants to change a note: "call `open_session`" | With its own `session` in that call, the same refusal, every time. **For a writer too**, not only for a lead. And after the user allowed the new session, the old one still says "ask" | **Loop** |
| B | The same for a lead, with `parameters` as they are | Refused, because the name is missing | Low |
| H | A session limited to a folder: `open_session` with `{"folder": "X"}` | A new session with **the same limit**, and the same refusal. Three times out of three. New, not in the handoff | **Loop** |
| I | `TRANSPORT_DISABLED` over HTTP: `read_capabilities` | The same refusal, because that is a request to the switched-off listener too. New. Read | **Loop** |
| D | `PLAN_EXPIRED` after the plan was applied and undone | The message says to read first, the action says to plan again | Medium |
| E | `FEATURE_DISABLED`, a missing plugin, a missing right | Nothing says that only the user can change it. For a feature the hint costs a call of up to 8 KB that says nothing new | Medium |
| C | `INVALID_PATH` | Our example, `Projects/Roadmap.md`, as if it were the note to read. For `open_session` a field that does not exist | Medium |
| F | `correct_request_parameters` with a `tool` | `{"field": "query"}` sent to that tool is refused. A mistake in `change_note` names `plan_changes` | Low |
| G | Several wrong fields | One is named. `read_note_links` with four named one | Rule 7 |

## What each refusal will say

No action gets a new name. Only D sometimes uses another one, `read_latest`, which exists.

| # | `action` | `tool` and `parameters` | The message, in short |
| --- | --- | --- | --- |
| A, lead | `open_session` | `open_session`, `{"name": "lead", "rights": "write"}` | If you lead this task, call it **without this session**. The user decides in Obsidian. Go on with the new session. If another agent started you, report it to that agent |
| A, others, and H | `open_session` | `open_session`, no `parameters` | It was opened that way. If the task needs more, open another **without passing this one**, and go on with the new one |
| I | `enable_transport` | no `tool`, `{"transport": "rest"}` | Only the user can switch it on, in Obsidian settings → Multi-Agent MCP. Tell them |
| D, applied before | `read_latest` | `read_note`, `{"path": ...}` | As now |
| D, too old | `plan_again` | no `tool` | Plan the same change again |
| E, feature | `enable_feature` | no `tool`, `{"feature": ...}` | Only the user can switch it on, in the settings under Features. Tell them if the task needs it, otherwise go on without it |
| E, missing plugin | none, as now | | The same, for the plugin |
| E, missing right | `mint_credential` | as now | Ask the user to create a credential that holds it. `credentials.md` promises this sentence, and the code never had it |
| C | `retry_with_vault_relative_path` | no `tool`, `{"field": "folder"}` | As now |
| F | as now | no `tool`, rest as now | As now. Every message already names the field |

## Decisions

Decided here, and open to objection:

| Question | Decision | Why |
| --- | --- | --- |
| A: change the code, or the words? | The words | If a lead could ask with its own session, "open one for a helper" and "give me more rights" would be the same call, and the user's yes could give a helper everything, deleting included. No right changes with words |
| G: how? | The simple checks of one request run together. **One** mistake is answered exactly as today, code included. Several are one `INVALID_ARGUMENT` with every message, and `fields` as the schema check has it | Moving the rules into the schemas would change codes that exist, such as 413 for a limit that is too high |
| G: what stays apart? | First an unknown field or a wrong type, then the rules, then what needs the vault. At most one refusal each | The schema check answers before the route runs. Two refusals instead of five is most of the gain |
| One name for `field`, `parameter`, and `fields`? | No, leave them | It would break programs, and the message names the field anyway |

## The code

- `core/auth/session-limit.ts`: the two texts, the name, and the folder is no longer a parameter when the action is `open_session`.
- `core/features/gate.ts`, and `transportStep` in `adapters/http/middleware.ts`: the messages, and no `tool`.
- `core/changes/service.ts`: `planGone` uses the path of the change it has already looked up. `requireNotePath` names the field, `path` or
  `operation.to_path`.
- `core/vault/paths.ts`: the third argument of `normalizeVaultPath` becomes the name of the field. The example goes.
- Without `tool`: `invalidOperation` and `findSection` lose that argument, and so do `requireNoteInclude` and `requireLinkDirection`. Also the
  hints in `semantic.ts`, `dataview.ts`, `credentials.ts`, `obsidian-templater.ts`, and `obsidian-smart-connections.ts`. Mostly lines that go away.
- **New, for G:** one function, `core/checks.ts`. `checkAll({ include: () => ..., path: () => ... })` runs every check, returns their
  values, rethrows a single refusal as it is, and joins several. Its keys are the names of the fields.
  Used where two or more rules can fail at once: `read_note`, `read_note_structure`, `read_note_properties`, `read_note_links`, `read_context`,
  `search_text`, `search_metadata`, `search_semantic`, and for `plan_changes` and `change_note` both paths and `expected_revision`. The last
  two matter most: each try sends the whole text again.
- `adapters/mcp/tools.ts`: `session` of `open_session` gets "Leave it out to get one for yourself." The list is at 19,238 of 20,000 bytes.

## Tasks

| # | Task | Done when | State |
| --- | --- | --- | --- |
| N-1 | The rule as a test. `call` in `tests/support/mcp-harness.ts` checks every refusal of every MCP test: with a `tool`, its `parameters` are fields of that tool, and none it requires is missing. `send_again_with` may leave some out | It fails today on F | done |
| N-2 | `tests/contract/recovery.test.ts`: one row for each pair of action and tool. It causes the refusal, makes the call, and expects where it ends. The pairs are read from `src/`, so a hint without a row fails, as in `token-safety.test.ts` | It fails today on A, B, H, and D | done |
| N-3 | A, B, and H: the words and the parameters. Tests for a lead and a writer that read only, and for a folder: who follows the hint changes the note, or waits for the user. A helper still gets no more than its opener | N-2 passes for them | done |
| N-4 | C, D, E, F, and I. Eight or so old checks expect the old hint and change with it, such as `paths.test.ts:421`, `capabilities.test.ts:247`, `middleware.test.ts:338`, `changes.test.ts:612`, and `semantic.test.ts:124` | N-1 and N-2 pass, and `task contract:check` shows no breaking change | done |
| N-5 | G: `checkAll`, a unit test, and for each route one call with everything wrong that names everything. One mistake alone still answers as before, 413 included | The old tests of single mistakes pass unchanged | done |
| N-6 | `scripts/e2e-check.py`: a lead that read first asks as the hint says, and a session limited to a folder gets out | `task e2e:check` has no failure in real Obsidian | done: 232 of 232, in Obsidian 1.16.2 |
| N-7 | Docs: the rule in `api-contract.md`, and `agent-tools.md`, `credentials.md`, `transport.md`, `docs/guide/troubleshooting.md`, `CHANGELOG.md`. Two examples show `scopes` and `instructions` in `recovery`, which the code never sent, and one sentence names a tool `search_vault` that does not exist | `task docs:check` | done |
| N-8 | `task architecture:spec`, `task api:spec`, `task verify`, `task check` | All pass | done |
| N-9 | Pull request, merge, release 0.5.1 together with the conflict fix, real vault | Every run on the commit is green | pull request, merge, and release agreed on 2027-01-02; the real vault waits for the user's yes |

All of it is one commit, because the steps change the same lines and the pull request is squashed anyway.

## Risks

- **Programs that read `recovery`.** One that calls `recovery.tool` whenever it is there gets better off. One that waits for it after
  `FEATURE_DISABLED` must change. None is known. The changelog says so plainly.
- **A joined refusal hides a code.** A limit that is too high together with a bad path is 400 and no longer 413. Alone it stays 413.
- **The name "lead".** An agent that sends the hint as it is appears to the user as "lead". That is true for whom the text speaks to.

## The article

Proposed: these sentences change, and the plugin does not. **Nothing is changed in Notion without the user's yes.**

| Rule | Now | Proposed |
| --- | --- | --- |
| 1 | "**Only the tools you can use.** An agent that may only read isn't shown the tools that write." | "**No writing tools for a reader.** An agent that may only read isn't shown the tools that write." |
| 3 | "So I put the sentence into the answer itself:" | "So when an agent changes a note without having read the latest version, the answer itself now says:" |
| 9 | "After each query, Obsidian gets a rest as long as the query took." | "After each query, Obsidian gets a rest as long as the query took, up to five seconds." And at the end: "My other limits still refuse with a waiting time. I've only turned this one around." |
| 10 | "When a session gets the same answer to the same call for the third time in a row, the answer carries a warning:" | "Over MCP, when a session gets the same answer to the same call for the third time in a row, the answer carries a warning:" |

Why not change the plugin: hiding more tools leaves agents with an old list, since most clients read it once. And a program that uses HTTP can count
for itself.

Rule 6 and the open point about the conflict hint are true after N-9. Rule 7 says "if three fields are wrong, name all three". After N-5 that
holds, except that an unknown field or a wrong type comes one refusal earlier.

## Left out

- **All wrong edits of one `edit_note`.** It names the first. A later edit often fails only because an earlier one did, so a full list would also name
  edits that are right.
- **"Retry later" for a note that Smart Connections does not know.** It may never appear there. The hint also names `search_text`, and over MCP the
  third same answer carries a warning.
- **A daily note folder that Obsidian allows and this API does not**, such as one starting with a dot. The agent cannot correct that path. Rare.
- **Runs with a real Claude** (`task e2e:eval`). They cost money, and the tests follow the hints to the letter.
- **The JSON and YAML plan.** Paused by the user.
