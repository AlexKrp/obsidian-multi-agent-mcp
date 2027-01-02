# Plan — optional MCP tools, then Dataview queries

Goal: a vault that does not use Templater or Dataview pays nothing for them in the MCP tool list, and a vault that uses Dataview can let
agents query its fields and tasks.

**Part 2 was dropped on 2027-01-02**, see [open-decisions.md](../open-decisions.md), "Dataview queries". What follows is how it was.

**Status: both parts are built.** Part 1 is merged, as pull request 37. Part 2 is on `feat/dataview-queries`, not merged. The user chose
shape A on 2026-12-28, see [question 1](#open-questions). What Dataview is and does: [research](../research/2026-12-28-0951-dataview.md).

## Decided with the user on 2026-12-28

| Question | Decision | Why |
| --- | --- | --- |
| Which features may be missing from the tool list? | Templater and Dataview, when their switch is off | They only help people who already use those plugins |
| Semantic search? | Always listed. Its switch stays, off by default | It is how an agent finds a note when it does not know the words, and `search_text` points to it |
| A second switch, for MCP only? | No. The switches in the settings decide | Two switches could contradict each other |

Decided here, and open to objection:

| Question | Decision | Why |
| --- | --- | --- |
| Does a missing plugin hide the tool? | No, only the switch. A call answers `INTEGRATION_UNAVAILABLE` | Plugins load one after another, so the list would change while Obsidian starts |
| A call to a tool that is not listed | Answered as today: `FEATURE_DISABLED` | A client that is connected still has the old list |
| Tell connected clients that the list changed? | Not now. The settings say that agents see it after they connect again | Our server offers no subscriptions (`maxSubscriptions: 0`). Add it if people stumble over this |
| `api/mcp-tools.json` | Keeps every tool and operation | The contract check then still protects all of them |
| The size limit | The list with both off stays under 20,000 bytes. From part 2 on, the full list stays under 22,000 | It was 19,965 on 2026-12-28 with templates in it, and must not grow unnoticed |

## Part 1 — optional listing, with Templater first

Branch `feat/optional-mcp-tools`, from `main`.

### How it works today

- `buildTools(document)` in `src/adapters/mcp/tools.ts` makes all 18 tools once. `createMcpEndpoint` in `endpoint.ts` keeps them in a map, and
  `tools/list` filters by role only.
- Templates are **not a tool**. They are the operation `create_from_template`, 608 bytes of schema inside `change_note`, and a sentence in
  `find_daily_note`. `plan_changes` does not name it.

### Changes

1. **`src/toggles.ts`:** a field `optionalInMcp?: true` on `FeatureToggle`, set for `templates` and `dataview`. The registry is the one
   place that says so; the endpoint and the settings both read it.
2. **`src/adapters/mcp/tools.ts`:** `buildTools(document, isOn = () => true)`, where `isOn` takes a `FeatureId`.
   - `ToolText` gets `feature?: FeatureId`. The tool is left out when `isOn` says no. Nothing uses it until part 2.
   - `ToolText` gets `whenOn?: { feature, text }`, a sentence added to the description only then.
   - One table, `OPERATION_FEATURES = { CreateFromTemplate: 'templates' }`. `selfContained` drops array entries whose `$ref` names a component
     that is off. The definition then disappears by itself, because only components that are reached are copied.
   - `find_daily_note`: the fixed text says to create the note with `create_file` and to fill in the note at `template_path` by hand.
     `whenOn` for `templates` adds that `create_from_template` does this, and to try it first.
3. **`src/adapters/mcp/endpoint.ts`:** `tools/call` keeps the full map, so a hidden operation or tool is still answered. `tools/list`
   takes its tools from `buildTools(document, isOn)` for the switches as they are at that moment, read with `resolved.features.enabled()`.
   Build the document once, and keep each list by the optional features that are on: at most four lists. The role filter stays.
   Correct the two comments that say the list depends on the role only and changes only with the plugin.
4. **`src/settings.ts`, `featuresGroup`:** for a toggle with `optionalInMcp`, add "Agents that are connected see the change after they connect again."
5. **`renderMcpTools`** does not change: without `isOn` it renders everything.

### Tests

| File | What it proves |
| --- | --- |
| `tests/contract/mcp.test.ts`, new | Templates off: `create_from_template` is nowhere in the listed JSON, names, schemas, and descriptions included. On: it is |
| Same, new | Switched while connected: the next `tools/list` differs, and the call made with the old list answers `FEATURE_DISABLED` |
| Same, new | Every name that a listed description mentions is itself listed, for a writer and a reader, with both on and both off |
| Same, `is what the endpoint serves` | Must pass every feature to `setUp`, because the default there has no `templates` |
| Same, `costs an agent under 20 KB` | The default of `setUp` has no `templates`, so it now measures the list with both off. Add the full list, from `renderMcpTools()`: still under 20,000 in part 1 |
| `tests/unit/settings.test.ts` | The sentence stands at Templates, and not at Semantic search |

The third test needs care: a reader is not shown `change_note`, but descriptions for readers may already name it. Run it first. If it finds
old cases, list them as exceptions in the test and note them in `known-issues.md`; do not fix them in this change.

### Tasks

| Task | What | Checked by | State |
| --- | --- | --- | --- |
| O-1 | Registry field, `buildTools`, the endpoint | The tests above, `task contract:check` | done: 19,238 bytes without templates, 19,957 with them |
| O-2 | The settings sentence | Unit test, and a look at the row in the isolated Obsidian | done |
| O-3 | Regenerate: `task api:spec`, `task architecture:spec` | `api/mcp-tools.json` changes only in the text of `find_daily_note`. `openapi.json` does not change | done |
| O-4 | Real Obsidian: `borrow()` in `scripts/e2e-check.py` lists the tools before and after it switches templates on | `task e2e:check` with Templater installed | done: 197 checks in Obsidian 1.16.2 |
| O-5 | Agents: `task e2e:eval -- --agents 3`, before and after | No task goes wrong that went right before | done: 24 of 24 before and after. A daily note from a template, which those tasks do not cover: 3 of 3 with the switch off, and 3 of 3 with it on |
| O-6 | Docs, see [below](#docs) | `task docs:check`, `task verify`, `task check` | done |

## Part 2 — `query_dataview`

Branch `feat/dataview-queries`, from `main` after part 1 is merged.

**Shape A of the research: the agent sends a Dataview query.** Confirmed by the user on 2026-12-28.

### What building it changed

Where this table differs from the text below, it counts, also over the next one.

| Below | Now |
| --- | --- |
| `index.initialized` is not true: refuse | Refused only while notes are missing **and** still arriving. One failed read in Dataview's first pass, such as a note that changes meanwhile, leaves the flag false until a restart. It happened in D-7, with every note in the index. Dataview itself answers then |
| Refused functions: the regular expression ones | `split` too. It takes a pattern |
| `FROM` anywhere | Only before the other lines. Dataview refuses it later, after it has gone through the whole vault once |
| A second query just runs | Queries take turns, with a rest after each, and wait up to 10 seconds. From the [audit](../research/2026-12-28-1503-dataview-agent-safety-audit.md), with six more fixes |
| "Stuck" when a second query sees the same notes missing | Only after 5 seconds. With several agents that query was a moment ago |
| Only the first line of a task | The lines below it are in a column `more`, which is there only when a returned task has some, and are cut at 200 characters with a `…`. Without it a due date on the second line was lost without notice, and an agent missed an overdue task |
| A task or list item inside a table | Its text, cut in the same way. As an object, `TABLE file.tasks` would send every field of every task |
| The name of the first row left out | Cut at 300 characters, because a group can be named by a paragraph |

### What the trial changed

D-1 ran on 2026-12-28 in Dataview 0.5.68: [results](../research/2026-12-28-1308-dataview-trial.md). Where it differs from the text below, this table counts.

| Below | Now |
| --- | --- |
| `FROM` is open | **Required.** Whole-vault queries stopped Obsidian for up to 441 ms, on 2,000 notes with 10,000 tasks. On a tenth it was 8 to 69 ms, and 139 ms once in 120 runs |
| `LIMIT` | It proves that there is more, but saves no time. `FROM` can still name the whole vault, so it makes a freeze rarer, not impossible |
| The limit for the wait | 220 ms, then answer with `behind` and the warning. Only notes of about 1 MB, or with thousands of tasks, take longer |
| `index.pages.get(path)?.mtime` | It is a date object: compare `mtime.toMillis()` |
| A parse error has a line and column | Not when the query just ends. Then, and when the place is our own `LIMIT` line, say that the query is not finished |
| `task` is the Markdown line | Only its first line, `${symbol} [${status}] ${text}`. Unusual spaces around the box do not match, and neither does a line that is there twice: say so in the schema |
| A task's own fields | A task without `due` shows the `due` of its note. The tool text has to say it |
| `csv(` | Sends a request only for an address that ends in `.csv`, and reads only `.csv` files, hidden ones too. It stays refused |

### Facts it rests on

Read in the source of 0.5.70, and run with Dataview's own code in Node on 2026-12-28:

| Fact | What we do with it |
| --- | --- |
| Lines run in order and `LIMIT` may repeat, so `\nLIMIT 51` can be added to any query, also after a comment or another `LIMIT` | We ask for one row more than wanted. The extra row proves that there is more |
| A parse error has `> 2 \| ...` and a `^` below the place. The added line does not shift the numbers | We take out line and column, and write our own message |
| A task holds all fields of its note. The raw answer for **100 tasks in one note is 9 MB** of JSON, and 142 MB for 400 | Never turn a raw answer into JSON. Copy four fields of each task |
| `query` returns matching tasks flat, each once. Only Dataview's own view puts them under each other | Leave `children` out, and only real matches are left |
| `csv(` is the only spelling the parser takes | Refusing that text closes web addresses and file paths |
| Function names can be put together: `("regex" + "test")(...)` works | The refusal of regular expressions is a help, not a wall |
| Rows whose calculation fails vanish, and `query` does not say so | The tool text says it. We cannot count them |

### Contract

`POST /v1/search/dataview`, `operationId: query_dataview`, scope `search:read`, feature `dataview`. Schema first, then the code.

Request, a strict object:

| Field | Type | Meaning |
| --- | --- | --- |
| `query` | text, 1 to 4,000 characters | A query that starts with `TABLE`, `LIST`, or `TASK` |
| `max_results` | 1 to 200, default 50 | Most rows |
| `max_response_bytes` | as everywhere | |

Answer: **one shape for all three types**, so an agent needs no case for each:

```json
{
  "columns": ["note", "status", "due"],
  "rows": [["Projects/Relaunch.md", "active", "2026-12-28"]]
}
```

| Query | Columns |
| --- | --- |
| `TABLE a, b` | `note`, or `group` after `GROUP BY`, then the names from the query. We pass `forceId: true`, so the first column is there even with `WITHOUT ID` |
| `LIST`, `LIST x` | `note` or `group`, and `value` when there is one |
| `TASK` | Always `note`, `heading`, `task`, `completed`. `task` is the Markdown line, such as `- [ ] Call the printer [due:: 2026-12-28]`. Groups are written out in order |

The first name is ours, because Dataview's "File" is a setting. No line number for a task: a task is changed by its text, with
`replace_text`.

How a value is written: text, number, true or false, and null as they are. A date is `2026-12-28`, or ISO 8601 with a time. A duration is ISO 8601. A
link is the path, with `#heading` when it has one. A web link is its address. Lists and objects follow the same rules inside. A
function or a page element is null.

`meta` is the content block of every answer, plus:

- `search`: `requested_mode` and `used_mode` are `dataview`, `provider` is `dataview`, `index_revision` is Dataview's number as text, `degraded` is false.
- `index`: `notes`, and `behind`, the notes whose newest text Dataview has not read yet.

More rows, or a row that does not fit: `truncated: true`, and one entry in `omitted` that names the first row left out, with `max_items` or
`max_bytes`. Stop at that row, so the order stays right. **No cursor**, as in `search_semantic`: the agent narrows the query or asks for more.

Refusals:

| Case | Code | What it says |
| --- | --- | --- |
| Switch off, plugin missing | `FEATURE_DISABLED`, `INTEGRATION_UNAVAILABLE` | From `requireFeature` |
| `index.initialized` is not true, or the object looks different inside | `INTEGRATION_UNAVAILABLE`, retryable | Dataview is still reading the vault |
| Cannot be parsed | `INVALID_ARGUMENT` | Line and column. Never Dataview's own text |
| Every row failed | `INVALID_ARGUMENT` | In which step, such as `where`. No text from a note |
| `csv(`, a regular expression function, `CALENDAR` | `INVALID_ARGUMENT` | What is not allowed, and `contains`, `startswith`, or `endswith` instead of a pattern |

### Reading its own writes

Dataview reads a changed note again a moment later. An agent that ticks a task and asks again must not see it open. So before the query,
compare the modified time of every Markdown file with `index.pages.get(path)?.mtime`. That costs no file read. If any is behind, wait in short
steps, yielding, until none is or a limit is reached; then answer, with `behind` and a warning. D-1 sets the limit. A note that never gets
into the index must not make every query wait, so remember the path and modified time of those we waited for in vain.

### Where the code goes

| File | What |
| --- | --- |
| `src/core/vault/ports.ts` | `DataviewPort`: `behind(files)`, `revision()`, and `run(query)`, which gives columns and rows, or a typed failure with line and column |
| `src/integrations/obsidian-dataview.ts`, new | The port over `pluginOf(app, 'dataview')`, a local interface for what we touch, values to JSON, and the parse error to line and column. It never calls `executeJs` |
| `src/core/search/dataview.ts`, new | `requireFeature`, the refused words, the added `LIMIT`, and the wait |
| `src/adapters/http/routes/dataview.ts`, new | Built like `routes/semantic.ts`: schema, guard, `admitVaultRead` with `release` in `finally`, budget, `recordRead` |
| `src/adapters/http/search-schema.ts` | `dataviewMetaSchema` beside `semanticMetaSchema` |
| `src/adapters/http/app.ts`, `src/main.ts` | `dataview` in `AppServices`, `registerDataview` last, and the port composed beside `semantic` |
| `src/toggles.ts` | `planned` goes, and the description says what is sent and what can go wrong |
| `src/adapters/mcp/tools.ts` | The text below, with `feature: 'dataview'` |

First text for the tool, to be corrected by what agents get wrong in D-7:

> Ask Dataview for a table of notes by their fields, or for tasks. Use it for tasks, inline fields such as "Due:: 2026-01-05", comparisons,
> sorting, and totals; for one property use search_metadata. Start with TABLE, LIST, or TASK, and narrow with FROM "Folder" or #tag. A
> missing field counts as smaller than any value, so write "due AND due <= date(today)". A row whose calculation fails is left out without
> notice. To change a task, pass its line to change_note with replace_text.

A reader is not shown `change_note`, so the last sentence has to be left out for that role, or worded without the tool's name.

### D-1, the trial, comes before any code

In the isolated Obsidian, with Dataview **0.5.68**, the version people get from the plugin directory. Put its `main.js`, `manifest.json`, and `styles.css` from
the GitHub release into `../test-vault/.obsidian/plugins/dataview/`, as [testing.md](../testing.md) describes for the other two.

| Question | How | What follows |
| --- | --- | --- |
| How long does Obsidian stand still? | The 2,000 generated notes of the load test, plus tasks and fields. `TASK`, `TABLE file.name`, and a `GROUP BY` over the whole vault | Over 100 ms, the freeze limit of the load test: `FROM` with a folder, tag, or link becomes a rule. Still over with `FROM` on a tenth of the vault: stop, and ask the user about shape B |
| How far behind is the index after a write? | Change a note through this API, then poll `index.pages`. 50 times, and with five writers | The limit for the wait: the slowest seen, doubled. Over 2 seconds: do not wait, only warn |
| Do the times agree? | Compare `mtime` for all notes when nothing is happening | If they differ without a change, `behind` needs another source |
| Are some notes never indexed? | An empty note, a note with broken YAML, a very long one | Whether remembering them is needed |
| Is a task's line exact? | Nested, numbered, with several lines, Windows line endings. Use `task` as `find` | Where it does not match, say so in the schema |
| Does `csv("https://...")` really send a request, and does `csv(".obsidian/app.json")` read the file? | A listener on this computer, never a foreign address | Only confirms the refusal, and gives the text for [security.md](../security.md) |

Write the results in a new research note. **Do not go on if they contradict this plan; change the plan first.**

### Tests

| File | What it proves |
| --- | --- |
| `tests/support/plugins.ts` | `fakeDataview`, with the shape seen in D-1, for all tests below |
| `tests/unit/dataview.test.ts`, new | Each kind of value; a link with a heading; error text to line and column; grouped tasks; a task without its other fields; a plugin that looks different inside |
| `tests/contract/dataview.test.ts`, new | Each query type; one row too many; a row that does not fit; every refusal; `csv(` in any place; `WITHOUT ID`; no text of Dataview or of a note in an error; the wait ends; `behind` and its warning |
| `tests/contract/mcp.test.ts` | A row in `CALLS`; the tool is missing when off and listed when on; the full list under 22,000 bytes |
| `tests/contract/token-safety.test.ts` | A row for `query_dataview`, with `dataview` among the features of `beforeEach` |
| `tests/unit/toggles.test.ts`, `capabilities.test.ts` | Dataview is no longer planned |

### Tasks

| Task | What | Checked by | State |
| --- | --- | --- | --- |
| D-0 | The user's answer to question 1 | | done: A |
| D-1 | The trial, and its research note | The table above | done |
| D-2 | Schema, route, and generated files, with a port that is not there yet | `task contract:check`, nothing broken in `v1` | done |
| D-3 | `obsidian-dataview.ts` and `fakeDataview` | Unit tests | done |
| D-4 | `core/search/dataview.ts`: refusals, `LIMIT`, the wait | Contract tests | done |
| D-5 | The MCP tool, and the limit for the full list | MCP and token tests | done: 21,025 bytes with everything on, 19,957 without Dataview |
| D-6 | Real Obsidian: a `dataview()` beside `borrow()` in `scripts/e2e-check.py`, skipped when the plugin is missing. It ticks a task and asks again | `task e2e:check`, on the newest and the oldest supported Obsidian | done: 222 checks in 1.16.2 and in 1.13.4 |
| D-7 | Agents: three tasks for `task e2e:eval`: what is overdue, a total for each group, and "tick this task". Then five agents at once | All right in three runs. No freeze over 100 ms, no lost change | done: 9 of 9, with 1 to 3 calls. Five agents, [below](#five-agents-at-once) |
| D-8 | Docs, see below | `task docs:check`, `task verify`, `task check` | done |

### Five agents at once

Three runs of about 8 seconds on 2026-12-28, in Obsidian 1.16.2 with a visible window, over MCP, on 2,000 notes with 10,000 tasks. In each of 8 rounds,
every agent asked what is overdue in a tenth of the vault, added a task to one shared note, looked for it, ticked it, and looked again.

- No line was lost, and every query saw what its agent had just written: 120 rounds, no error.
- The longest freeze was 62 ms. The overdue question took 176 to 186 ms in the middle and 257 ms at most, waiting for each other included.
- Done with a throwaway script. Not checked: a minimized window, more than five agents, and a query over the whole vault at the same time.

### Ordinary questions to Claude Code

On 2026-12-28, in Obsidian 1.16.2 with the test vault, because the user has no Dataview in their own. A mock studio: projects with due dates, people,
books, a long archive, nested, numbered, and cancelled tasks, a task over two lines, the same task under two headings. 21 questions without the
word Dataview, but for two that give a query to run. Judged by the notes and the answer.

- Before `more`: Sonnet 5.6 21 of 21, Haiku 5.5 41 of 42. Haiku missed an overdue task, because its date was on the second line and not in the answer.
- After: Sonnet 21 of 21, and Haiku 20 of 20 on the two questions about that task. No note was changed that should not be, and no web request left.
- With Dataview off, or the tool switched off, the agents found the same answers by reading notes.
- Haiku often reads the notes one by one instead of asking Dataview. Right as well, with more calls.
- Text that a person types is seen after about 2 seconds, when Obsidian saves the note. `behind` is 0 until then. It is so for every read.

### If the answer to question 1 is shape B

D-1, the port, the value rules, the answer, and the wait stay. The request changes: `type`, `from`, `where` as a list of `{field, is, value}`, `sort`, and
`group_by`, from which we write the query. Then nobody can write `csv(`, a pattern, or a slow expression, and the refused words go. Totals and
calculations go too. Write its schema into this plan before D-2.

## Docs

| File | Part 1 | Part 2 |
| --- | --- | --- |
| `docs/internal/agent-tools.md` | "The tool list never depends on toggles" gets its exception, and the two limits | The tool in the table |
| `docs/internal/integrations.md`, `search.md`, `security.md` | | Built; the query rules; what stays open: a query can still freeze Obsidian |
| `docs/internal/api-contract.md`, `testing.md`, `roadmap.md`, `open-decisions.md` | | The route; how to install Dataview; phase 6; the tested version |
| `docs/guide/features.md` | Templates: connect again after switching | A section with a request to try, and Dataview leaves the "not built yet" line |
| `docs/guide/troubleshooting.md` | "The agent does not see the tool" | |
| `README.md`, `CHANGELOG.md` | Changelog | Both. The README says today that agents cannot run Dataview queries |
| `AGENTS.md` | | Nothing: Dataview is a feature there already |

`phase-5a-tracker.md` also states the old rule. It is a record of that phase and stays as it is.

## Left out on purpose

- DataviewJS, `CALENDAR`, and queries relative to a note (`this`, `[[]]`).
- Running the queries that stand in the user's notes.
- A cursor, and a count of all matches.
- Ticking a task through Dataview. `change_note` does it, with the history and undo.
- Bases. It has no documented call that returns rows without an open view.

## Risks

- **A query can freeze Obsidian** until it is restarted, if an agent wants that or a note tricked it into it. No note is changed by it. The switch is off by
  default and its text says so. This is the price of shape A.
- **Dataview is hardly maintained.** If Obsidian changes and it breaks, the answer is `INTEGRATION_UNAVAILABLE`, not a wrong one, as long as the port checks the shape.
- **`behind` covers notes that changed, not failed rows.** An agent can still miss a row whose calculation failed.

## Open questions

1. **Shape A or B?** Answered on 2026-12-28: A. The choice was: A: the agent writes the query. Everything Dataview can do, and the least code, but the first risk stays. B: the agent sends fields. No such
   risk, less power, more code.
2. **One release or two?** Recommended: both parts as 0.4.0.

**Pushing, merging, releasing, and the real vault each need the user's yes.**
