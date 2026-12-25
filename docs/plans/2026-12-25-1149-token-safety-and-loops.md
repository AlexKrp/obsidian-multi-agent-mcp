# Plan — smaller answers, and no loops, before the first run

Goal: an agent never pays for text it already has, always gets less when it asks for less, and is never sent in a
circle by one of our own answers.

**Status: approved 2026-12-25, being built.** The state of each task is in its table. It comes before the first run in the real vault, and before
Part B of the [logging plan](2026-12-25-1109-api-logging.md).

## What was measured

On `ac6db4d`, through the real MCP endpoint or HTTP app over a mock vault. Checked in real Obsidian afterwards, see below.

| # | What happens | Measured | Cause |
| --- | --- | --- | --- |
| 1 | `read_context` sends the link list even after reporting it as left out | **92 KB** for 900 backlinks, with a limit of 2,000 bytes | `assembleContext` in `src/core/context/service.ts` adds `graph` without checking that it fitted |
| 2 | `read_context` names every neighbour it left out, in two places | 41 KB with a limit of 2,000 bytes, 250 backlinks | `assembleNeighbours`, up to 200 names, sent in `data.omitted` and `meta.omitted` |
| 3 | A plan repeats the note | 21.8 KB to create a 20 KB note, 36 KB to delete a 34 KB one | `diffOf` in `src/core/changes/operations.ts`, with a default limit of 50,000 bytes |
| 4 | Two words changed far apart count as the whole note changed | No diff at all for a 34 KB note | `diffOf` makes one hunk, a known shortcut |
| 5 | A change can be applied twice | The same line was added twice by following our hints | `planGone` answers `plan_again` for a change that **was** applied |
| 6 | Paging starts over after any edit in the vault | Page 2 refused three times out of three | `decodeCursor` refuses a cursor from another vault revision, and every edit makes a new one |
| 7 | A next page that is the same page | The same cursor again, with no entries | `pageOf`, when the next entry alone is over the limit |
| 8 | Links that do not fit cannot be read at all | Nothing returned for 900 backlinks, and no next step | `read_note_links` has no pages |
| 9 | Unknown arguments are ignored | `read_note` with `limit: 5` returned all 35 KB | Request schemas are not strict |
| 10 | A misspelt field in an operation is refused without its name | `Check: operation.` | `invalidArgumentFromValidation` drops the names |

Already right, and not touched: `apply_changes` and `undo_changes` answer in about 350 to 420 bytes, the same key never
applies twice, a stale write is refused, and searches and folders come in pages.

### In real Obsidian

`task e2e:eval` in the isolated Obsidian, and a read-only check in the real vault with a `reader` credential, both on 2026-12-25.

| Finding | Isolated, 1,000 generated notes | Real vault |
| --- | --- | --- |
| 1 | 59 KB with a limit of 2,000, 900 backlinks | 17 KB with a limit of 2,000 |
| 2 | 38 KB with a limit of 2,000 | 25 KB with a limit of 2,000, and 68 KB with a limit of 50,000 |
| 3 | 21 KB to create a 20 KB note, 22 KB to delete it | Not measured: a reader cannot plan |
| 6 | Not seen | Not seen in 20 tries, up to 10 seconds apart. Nobody confirmed an edit in that time |
| 8 | Nothing returned for 900 backlinks | Every link fitted. The most-linked note took 9 KB |
| 9 | Not measured | `limit: 5` was ignored |

Findings 4, 5, 7, and 10 were seen over the mock vault only.

The eval also gave Claude Sonnet 5.6 four tasks, three times on the older API and three times on this one. In the valid runs
both did all of them. This API cost less in three tasks and more in the short lookup (0.030 against 0.018 USD), and used more
input tokens in all four. Three new findings:

| # | What happens | Measured | Cause |
| --- | --- | --- | --- |
| 11 | Tool descriptions are long, and every step pays for them | 30 KB, the older server 8 KB | 17 tools. `plan_changes` alone is 8.7 KB, and parameter texts are 12 KB together |
| 12 | An eleventh short agent is refused | 3 of 12 runs, all on one credential | 10 sessions a role, and a finished agent keeps its own for ten minutes |
| 13 | Every task starts with one more call | `open_session`, about 17,000 input tokens, mostly cached | Each change needs an owner |

**Steps cost more than answers do.** Each step sends the conversation again. The part that never changes, mostly tool
descriptions, was about 70% of the input tokens when an agent edited a note, and 96% when it looked up a fact.

## Decisions

| Question | Decision | Why |
| --- | --- | --- |
| Which plans show a diff? | All except `create_file` and `delete_file`, where `diff` is always null | The agent sent that text, or can read the note. `replace_file` keeps its diff, because it shows what a rewrite changed by accident |
| How long may a diff be? | 4,000 bytes by default. `max_response_bytes` on `plan_changes` raises it, up to 50,000 | One knob that already exists. About 1,000 tokens show where an edit lands |
| What if a diff is too long? | Null, named in `meta.omitted`, and a warning: the plan is good, apply it, or plan again with a larger limit to see it | Without the warning an agent could plan again and again |
| Applied already, with another key? | The first answer again, with the same warning a repeated key gives. If the change was undone since, `PLAN_EXPIRED` stays | Doing it twice is the harm. Only the same role gets the answer, as today |
| An old cursor? | Carry on from the same position, with a warning that entries may repeat or be missing | A refusal can go on forever while the user types. **This reverses an earlier decision** in `cursor.ts`, which feared a silent gap. It is no longer silent |
| An entry too big for the limit? | Name it as left out and move the cursor past it, when it is the only one on the page | Every page moves forward, and one huge entry cannot block the rest. When other entries fitted, the cursor still points at it, as today |
| `data.omitted` in `read_context`? | **Keep it** | Removing a field breaks our first priority, and the contract check refuses it |
| How are left-out neighbours named? | The 20 strongest by name, then one entry for the note itself and a warning with the number | The list was larger than the answer. The one-entry form already exists for notes past the first 200 |
| Links in pages? | Yes: `cursor`, and 100 links a page by default instead of 50,000 | The same as folders, tags, and properties. 100 links are about 11 KB |
| Unknown arguments? | Refused by name, over HTTP and MCP, in the shared schemas | An ignored limit costs an agent the whole note. One rule for both |
| A block on repeated calls? | **No, a warning** on the third identical call with the same answer | An agent may read a note again for good reason, such as after its context was shortened |

**Different from what was proposed in the chat:** `data.omitted` stays, `replace_file` keeps a short diff, and an entry too
big for the limit is passed over instead of refused. Rows 1 and 10 were found or added while planning.

### What this does to the contract

No field, route, tool, or error code goes away, so no new version is needed. These behaviours change, and are safe to
change now because nobody uses the API yet:

- A request with an unknown field answers 400. It used to be ignored.
- `plan_changes` and `read_note_links` have smaller defaults.
- `diff` is null in more cases, which its schema already allows.
- `inbound`, `outbound`, and `unresolved` can hold one page, and `meta.next_cursor` says so.

## Tasks

Contract first in each: the schema and its description, then the test that fails, then the code. Each part is one commit.

### Part 1 — answers that ignore the limit

| Task | What | Proof | State |
| --- | --- | --- | --- |
| T-1 | `graph` is only in the bundle when it fitted, like the other parts. A warning then names `read_note_links`. `src/core/context/service.ts` | 900 backlinks and a limit of 2,000: no `graph`, and under 1 KB. In `tests/contract/context.test.ts` | done |
| T-2 | `assembleNeighbours` names the 20 strongest left-out neighbours, then one entry for the note and a warning with the number. Clipped excerpts are named as before | 250 backlinks and a limit of 2,000: under 8 KB. The test "declares the outbound side…" in `tests/unit/context.test.ts` expects 199 names and changes to 20 | done |

### Part 2 — plans

| Task | What | Proof | State |
| --- | --- | --- | --- |
| T-3 | `diffOf`: when as many lines were removed as added, compare them line by line, with one hunk for each group of changed lines and right counts. Otherwise one hunk, as now. Update the `shortcut:` comment | Two words at both ends of a 500-line note: two hunks, 2 added, 2 removed. `tests/unit/change-operations.test.ts` | done |
| T-4 | `src/adapters/http/routes/changes.ts`: no diff for `create_file` and `delete_file`, a default of 4,000 bytes, and the warning. New wording for `diff`, the limit, and the tool description of `plan_changes` | Creating 20 KB and deleting 34 KB: under 1 KB each, with right counts and `truncated: false`. A long edit: null, named, with the warning, and shown when the limit is raised | done |
| T-5 | `ChangeService.apply`: when the plan is gone but this role applied the change, and nothing undid it, return that record as a repeat. The warning no longer says "this key" | Same change, another key: 200, one line in the note. After an undo, or from another role: `PLAN_EXPIRED`. After a restart: still the first answer | done |

`undo_changes` needs no such fix. A second undo with a new key meets the note already put back and is refused.

### Part 3 — pages

| Task | What | Proof | State |
| --- | --- | --- | --- |
| T-6 | `decodeCursor` no longer refuses another revision. `pageOf` compares it and returns a warning, which its callers pass on: text search, metadata search, folders, tags, and properties. The journal's own cursor keeps its fixed revision. A cursor for another question is still refused | An edit between pages: page 2 arrives with the warning. The tests that expect a refusal, in `cursor`, `search-text`, and `search-metadata`, change | done |
| T-7 | `pageOf` moves past an entry that is over the limit when the page is otherwise empty | With a limit of 50 bytes, no two cursors are the same and the last page ends. "Resumes exactly there" in `search-text.test.ts` still passes | done |
| T-8 | `read_note_links` takes `cursor` and defaults to 100 links. The three lists are paged together with `pageOf`: outgoing, unresolved, then incoming. `returned_items` counts links. An unfinished index walk is still null. MCP gets `max_results` and `cursor` for this tool | 900 backlinks: 9 pages, each one once, each page under 15 KB, for all three directions | done |
| T-9 | Two hints name the wrong setting: "Raise max_results" becomes `max_inbound_rows` for links, and `read_note_links` for a note read. In `links.ts` and `note-read.ts` | A test reads both warnings | done |

### Part 4 — unknown arguments

| Task | What | Proof | State |
| --- | --- | --- | --- |
| T-10 | `z.strictObject` for the 18 request schemas whose name ends in `Query` or `Request`, and the filters and conditions inside them. MCP input schemas say `additionalProperties: false` | One test goes through every route in the OpenAPI document that takes input, sends an unknown field, and expects 400. A new route is then covered by itself | done |
| T-11 | `invalidArgumentFromValidation` names unknown fields, such as `operation.position`. At most 10 names of 80 characters, because they are the caller's text | A misspelt field is named over HTTP and MCP. 1,000 unknown fields: a refusal under 2 KB | done |

`read_capabilities` and `read_workspace` take no parameters over HTTP, so an extra one still does nothing there.

### Part 6 — fewer and cheaper steps (from the eval)

| Task | What | Proof | State |
| --- | --- | --- | --- |
| T-16 | Shorten the tool and parameter descriptions. No name, type, or limit changes | The tool list is under 20 KB, and `task e2e:eval -- --agents 3` gets no task wrong that it got right | done |
| T-17 | Raise `MAX_SESSIONS_PER_ROLE`. First check what else relies on 10, and choose the number from that | 20 short agents in a row on one credential all get a session | done |
| T-18 | Over MCP, a call without `session` opens one, and the answer names it. `open_session` stays, for an agent that wants a name | One call reads a note. Every read and change still belongs to one session. An agent that never passes the id on is told so, and cannot lock others out | done |
| T-19 | `change_note`: plan and apply one small edit in one call, with the same revision check, idempotency, journal, and undo. Rewriting a whole note and deleting one keep the two steps | A stale revision writes nothing. The same key applies once. Undo works. `plan_changes` stays read-only | done |
| T-20 | A `reader` credential does not see the tools that change notes. This reverses decision 4 of the [Phase 5b plan](2026-12-24-2258-phase-5b-mcp-write-tools.md) for roles only: switches can change while a client is connected, a role cannot | The list for each role. A call to a hidden tool still answers `PERMISSION_DENIED` | done |
| T-21 | An agent can read one section of a long note, and is told how before it reads all of it | One section of a 30 KB note: under 3 KB | done |
| T-22 | `read_note_links` takes `path_prefix`, for "which notes in this folder link here" | The eval's `links` task needs one read | done |
| T-23 | The third identical call in a session with the same answer carries a warning. It is never refused | Two calls: no warning. Three: a warning. An edit in between starts the count again | done |
| T-24 | Loop tasks in the eval: a note that changes halfway, a search without results, a note that is cut off, and a feature that is off. Each has a most number of calls | All pass within it | done |

**Measured after this part**, with the same tasks, notes, and model (Claude Sonnet 5.6), three runs each, all right. The older
API and the first column are from the run before; it did not change.

| Task | Older API | Before | After |
| --- | --- | --- | --- |
| Add a line to a 30 KB note | 56k tokens, 0.102 USD | 113k, 0.078 | 60k, 0.066 |
| Change a word in two places | 95k, 0.148 | 114k, 0.085 | 60k, 0.067 |
| Which notes in a folder link here | 90k, 0.089 | 116k, 0.071 | 27k, 0.022 |
| Look up one fact | 17k, 0.018 | 66k, 0.030 | 26k, 0.026 |

The four loop tasks passed three times out of three, in 1 to 5 calls. No call was repeated. The tool list went from 28.6 KB to
20.0 KB for a `writer` and 12.1 KB for a `reader`. The lookup still costs more than on the older API, because 18 tools
take more room than its own do.

### Part 5 — keep it that way, and finish

| Task | What | Proof | State |
| --- | --- | --- | --- |
| T-12 | `tests/contract/token-safety.test.ts`: a vault with a long note, 900 backlinks, and a full folder. Every tool is called through MCP, with its default limit and with 2,000 bytes, and its answer measured. Plus the path of finding 5, following each hint to the end | The table below, as assertions. A new tool without a row fails | done |
| T-13 | Docs: `write-model.md` (inspect, apply), `api-contract.md` (limits, `returned_items`, links, `PLAN_EXPIRED`, unknown fields), `context-retrieval.md` (left-out neighbours), `search.md` (cursors), and `agent-tools.md`. Module comments in `cursor.ts`, `text.ts`, `links.ts`, and `context/service.ts` that explain the old rules | `task docs:check` | done |
| T-14 | `task api:spec`, `task architecture:spec`, `task contract:check`, `task verify`, `task check` | All pass. `contract:check` reports no break | open |
| T-15 | `task e2e:check` gains questions: a plan without the note text, an apply repeated with another key, a page after a real edit, and an unknown argument. Then `task e2e:load -- --writes --transport mcp` with five agents | All right in the isolated Obsidian. No lost update | open |

## Largest answers, after

| Call | Now | After |
| --- | --- | --- |
| Plan: create 20 KB, or delete 34 KB | 21.8 KB, 36 KB | under 1 KB |
| Any other plan, default limit | up to 50 KB | under 5 KB |
| `read_context`, 250 backlinks, limit 2,000 | 41 KB | under 8 KB |
| `read_context` with links, 900 backlinks, limit 2,000 | 92 KB | under 1 KB |
| `read_note_links`, 900 backlinks | nothing | under 15 KB a page |

## Order

1. Parts 1 to 4, then 6, then 5, one commit each. The eval runs after each group, and a change that makes a task fail is taken back. Part 2 matters most, because finding 5 is the only one that puts wrong text in a note.
2. Ask the user before copying the build to the real vault. `data.json` there is left alone.
3. The first run, reading only: "Change notes", "Delete notes", and "Templates" off, as the install handoff says. On
   2026-12-25 all three were on in the real vault.
4. Part B, the request log, from the logging plan. If it shows the same agent asking for the same note over and over,
   decide then what to do about it.

## Risks

- **A page can miss an entry** when the vault changes between two pages. The warning says so. Before, the agent got nothing.
- **Strict requests can refuse an agent that adds arguments of its own.** The refusal names them, so the next try works.
- **An agent may trust a plan without seeing it.** The counts, the new revision, the revision check, and undo all stay.
- **Smaller pages mean more calls** for a note with very many links. `max_results` can be raised.

## Left out

- A block on repeated calls, see above.
- A cursor that remembers the last entry by name. It would not miss entries, but would be longer and hold a note's
  path. Do it if the warning turns out to matter.
- A full line diff, for edits that add and remove different numbers of lines far apart.
- Sending each MCP answer once instead of twice, as text and as structured content. Clients that read only text need the
  first. **Not checked:** whether the user's client gives both to the model. Look at that in the first run.
- The older API and MCP plugins. They are only a comparison here.
