# Plan — several edits in one call, and adding text without a conflict

Goal: fewer calls for the same work, with nothing lost. Every call an agent makes costs a whole model step, which is far
more than the bytes of the answer.

**Status: built 2026-12-25, all but E-8**, which is asked for separately. One decision changes a rule of this project, see [The rule that changes](#the-rule-that-changes).

## Today

| Job | Calls today | After |
| --- | --- | --- |
| Set a property, add a line under one heading, rewrite another section | 1 read, then 3 changes, one after the other, because each needs the revision the one before returned | 1 read, 1 change |
| Add a line to a log or a daily note | 1 read, 1 change | 1 change |
| Five agents add to one note at the same moment | Read, change, conflict, read again, up to three times | 1 change each |

Measured: in the load run of 2026-12-25, five agents gave up 133 of 690 lines after three conflicts each. In the team run of Phase
5b it was 3 of 20. Nothing was lost, but those lines needed somebody else.

## Part 1: several edits in one call

A new operation, `edit_note`, taken by `change_note` and `plan_changes`:

```json
{"type": "edit_note", "edits": [
  {"type": "set_properties", "properties": {"status": "active"}},
  {"type": "append_to_section", "heading": ["Log"], "content": "- Kickoff done"},
  {"type": "replace_section", "heading": ["Next"], "content": "Write the brief."}
]}
```

| Question | Decision | Why |
| --- | --- | --- |
| A new operation, or a list in place of `operation`? | A new operation | Nothing existing changes, and it works in both tools at once |
| Which edits? | The seven small ones that change text or properties: `append_to_section`, `replace_section`, `insert_before`, `insert_after`, `replace_text`, `set_properties`, `remove_properties` | Creating, moving, and deleting are not edits of a text. Replacing a whole note leaves nothing to combine |
| In what order? | As listed, each on the result of the one before | The only order an agent can predict |
| What if one does not fit? | **All or nothing.** The refusal names the edit in `recovery.parameters.field`, such as `operation.edits[1].heading`, with the same help as today | Half an edit is worse than none, and the agent corrects one entry instead of guessing |
| How many? | At most 20 | A bound on the work. The body limit applies as well |
| History and undo | One change, one entry, one undo | It was one decision |
| Rights | What all its edits need together | `required_scopes` is a list already |
| Several notes in one call? | **No** | Obsidian cannot change two notes in one step, so "all or nothing" would be a promise we cannot keep |

The core is a loop over `editNote`, which is a pure function already. The history format does not change: `operation` is free text
there, and an older build reads the new name without trouble.

**Known limit:** the diff of `plan_changes` shows edits far apart as one large block, as it does today for uneven edits. `change_note`
returns no diff, so most calls are not affected.

## Part 2: add text without reading first

`expected_revision` takes one special value, `"any"`, and only for `append_to_section` in `change_note`:

```json
{"path": "Daily/2026-12-25.md", "expected_revision": "any",
 "operation": {"type": "append_to_section", "heading": ["Log"], "content": "- Kickoff done"}}
```

The plugin reads the note, adds the text, and writes, all in the one queue that every change already goes through. So two agents never
collide.

| Question | Decision | Why |
| --- | --- | --- |
| How is it asked for? | `"any"`, never by leaving the field out | Leaving it out would be an easy mistake in every other change. `null` already means "must not exist" |
| Which operations? | `append_to_section` only, with or without a heading, and not inside `edit_note` | It only adds. Everything else can remove or move text the agent has not seen |
| What if the heading is missing or not unique? | Refused with the headings the note has, as today | |
| What if the note does not exist? | `NOTE_NOT_FOUND`, as today | Creating it silently would hide a wrong path |
| What if the user types in that note at that instant? | The check inside the write still catches it. The plugin then reads again and tries again, at most three times, and after that answers `REVISION_CONFLICT` | The user's text is never overwritten |
| `plan_changes` with `"any"`? | Refused, with a pointer to `change_note` | A plan is made for one exact revision |

### Three traps, and how they are closed

1. **The same line twice.** Today a repeated `change_note` is recognised because the note has moved on, so the revision no longer fits.
   With `"any"` it always fits, and an agent that lost the answer would add its line again. So the same request from the same session
   gets the first answer, with a warning. An agent that really wants the same line twice passes a revision. After an undo, the
   request works again.
2. **Overwriting text nobody read.** The answer normally carries `new_revision`, "the `expected_revision` for your next change". After a
   blind append the agent has not seen what others wrote, so that revision would let it replace a section it never read. So
   `new_revision` is `null` there, and the agent has to read before any other change. The history keeps the real revision.
3. **Trying again when the text may be there already.** Found while building. When Obsidian fails halfway and the note then matches neither
   side, the answer is `REVISION_CONFLICT` too, like for a plain conflict. The plugin looks in its history which of the two it was, and
   does not try again after the first kind.

### The rule that changes

`AGENTS.md` says that every write carries an expected revision. The new rule: **every write that can remove or replace text carries the
revision the agent read. Text that is only added may go to the note as it is now.** Inside the plugin the exact revision is still checked
in the same step as the write, so no update can be lost.

## What it costs in the tool list

An agent pays for the list at every step, and it is at 19,990 of 20,000 bytes. A draft of both parts adds 432, so 422 have to go. The
limit stays.

| Where | Bytes |
| --- | --- |
| `minimum` on numbers, which the plugin checks anyway, as it already does for `minLength` | about 260 |
| `maxItems` in the search tools, for the same reason | about 55 |
| Shorter wording in the tools for changes | about 170 |

`edits` is listed as "any operation here that changes text or properties", instead of naming the seven again. The HTTP document
describes them exactly, and the plugin checks them exactly for both.

## Tasks

| Task | What | Checked by | State |
| --- | --- | --- | --- |
| E-1 | `edit_note` in `operations.ts`: the loop, the index in refusals, the rights of all edits | Unit tests: order, all or nothing, each refusal names its edit, nothing changed is refused, line endings kept | done |
| E-2 | The contract and routes, in both tools; "edited" in settings | Contract tests: one history entry, one undo, a folder limit, a repeated call, a create or delete inside `edits` refused; `task contract:check` | done |
| E-3 | The tool list under 20,000 bytes, and one sentence in `change_note` that says when to use it | The size test | done |
| E-4 | `"any"` in `service.ts`: inside the queue, with three tries, and the traps | Tests: two at once, a repeat, a repeat after undo, an edit by the user in between, `new_revision` null, all other operations refused, a folder limit, the templates folder | done |
| E-5 | `task e2e:check`: both parts in real Obsidian, undo included | All checks pass | done |
| E-6 | `task e2e:load -- --writes --append`: five agents add to one note with lost answers, over HTTP and MCP | No line lost, none twice, **none given up** | done |
| E-7 | `write-model.md`, `agent-tools.md`, `concurrency.md`, `open-decisions.md`, `known-issues.md`, `AGENTS.md` | `task docs:check` | done |
| E-8 | A real Claude session does the three jobs from the first table with the old and the new build. Costs usage, so it is asked for separately | Calls and bytes, written down here | open |

Three commits: E-1 to E-3, then E-4, then E-5 to E-7. Each runs the full gate.

## Risks

- **Agents may use `"any"` where reading first would be better**, such as adding a line that is already there. The tool text says it is for logs
  and lists. E-8 would show it.
- **A new session does not know the requests of an old one.** An agent that loses its answer and its session can still add a line twice. The
  text is only doubled, never lost, and undo removes it.
- **An undo is refused once somebody has added after it**, as today: newest first.
- **Going back to an older build** is safe for the history. An agent that still sends the new forms gets a refusal, and nothing is written.

## Not in this plan

Several notes in one call, `"any"` for other operations, merging edits, creating a missing note or heading, a better diff for edits far
apart.

## Results in real Obsidian

Measured on 2026-12-25 in the isolated Obsidian 1.16.2, with five agents that add to one note at the same moment and one to their own.

- `task e2e:check`: 161 checks passed, 14 of them new.
- The tool list is 19,985 bytes, five less than before.

| | With `"any"`, HTTP | With `"any"`, MCP | With a revision, MCP |
| --- | --- | --- | --- |
| Lines added | 530 | 510 | 352 |
| Conflicts | 0 | 0 | 396 |
| Given up after three conflicts | 0 | 0 | 88 of 440 |
| Answers thrown away on purpose | 88 | 85 | 181 |
| Lines lost or doubled | 0 | 0 | 0 |
| A write, 95% within | 343 ms | 360 ms | 111 ms |
| Freezes over 50 ms | 0 | 0 | 0 |

A write with `"any"` takes longer because it waits for its turn, reads, and plans in the same call. With a revision those are calls of
their own.
