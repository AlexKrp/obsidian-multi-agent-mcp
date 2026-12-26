# Plan — fixes from the first pilot

Goal: a team of agents can correct its own text in a note that others are writing to, and no answer sends an agent on a
call it does not need.

**Status: built, except part 4, which was measured and dropped.** One decision changes a rule of this project, see [The rule that changes](#the-rule-that-changes).
Planned version: **0.2.0**, because it adds abilities. Nothing in `v1` is removed or renamed.

## What the pilot showed

A lead and seven readers worked in a real vault with 0.1.0 until a blocker stopped them, as they had been told. From the request
log and the change history:

| | |
| --- | --- |
| Requests | 251 in 6.5 minutes, 2 MB of answers |
| Changes | 17, all saved, in an unbroken order. The 13 additions removed nothing. None outside the allowed folder |
| Refusals | 4, all `REVISION_CONFLICT` on one shared note |
| Blocker | One agent could not correct one phrase in its own table row: three conflicts in a row, because others added rows every few seconds |
| Reads of the shared note | 19, about 110 KB, mostly to get a revision |

## Every issue and what happens to it

| # | Issue | Result |
| --- | --- | --- |
| 1 | A correction in a busy note always conflicts | **Fix**, part 1 |
| 2 | `new_revision` is null after adding text, and nothing says why | **Fix**, part 1 |
| 3 | The first read of a long note returns no text | **Fix**, part 2 |
| 4 | `pre_filter_stale: true` in every answer of `search_metadata` | **Fix**, part 3 |
| 5 | A search snippet shows properties, or a short word inside a longer one | **Fix**, part 3 |
| 6 | No search for an exact phrase | **Fix**, part 3 |
| 7 | Searches take up to 2.7 seconds, and 4 for the whole vault | **Fix**, part 4 |
| 8 | An unquoted property such as `85310e5` is read as the number 8531000000 | **Fix**, part 2 |
| 9 | Nothing says how long a session lasts | **Fix**, part 5 |
| 10 | Nothing shows which session opened a subagent's session | **Fix**, part 5 |
| 11 | With `section`, `content_range.total` is the end of the section, and the tool does not say so | **Fix**, part 5 |
| 12 | Answers are a little over `max_response_bytes` | **Wording**, part 5: the limit is for the content, not for the wrapper around it |
| 13 | `vault:delete` is listed while Delete notes is off | **No change.** Scopes are rights, and `read_capabilities` reports the switch beside them. Hiding the right would make an agent tell the user to change the role, which is the wrong fix |
| 14 | `read_note` gives tags without `#`, `search_metadata` with it | **No change in `v1`.** It would change published values, and every filter takes both forms. Noted for `v2` |
| 15 | Tags such as `#tv`, `#3-`, and colour codes | **Not ours.** They are in the text, and Obsidian itself reads them as tags. Noted in `known-issues.md` |
| 16 | An agent ran `wc` on vault files, and 18 notes were read by several agents | **Prompt**, part 6 |

## Part 1: correct text in a busy note

`replace_text` in `change_note` takes `"any"` as `expected_revision`, when `expected_count` is 1:

```json
{"path": "Projects/Inventory.md", "expected_revision": "any",
 "operation": {"type": "replace_text", "find": "| 0004 | keep |", "replace": "| 0004 | drop |", "expected_count": 1}}
```

It runs where adding text already does: one turn in the queue of all changes, with the exact revision still checked inside the write.

| Question | Decision | Why |
| --- | --- | --- |
| Why is it safe without a revision? | The agent names the exact text it replaces, and that text must be there exactly once | It cannot remove text it does not know. That is the same proof a revision gives, for the part that changes |
| Why only once? | With more, somebody else's copy of the text could be replaced too | Longer `find` text makes it unique |
| What if the text is not there, or twice? | Refused, with the number found, as today | |
| `replace_section`, `insert_*`, properties, `edit_note`? | Still need a revision | They remove or place text by position, not by its words. Several corrections are several calls |
| `plan_changes`? | Still refuses `"any"` | A plan is for one exact revision |

**The trap: the same correction twice.** Adding text looks for an earlier identical request first, and answers "already done". For a
correction that is wrong: `[ ]` to `[x]`, back by somebody else, and `[x]` again would be answered as done and not be done. So:

- When `replace` does not contain `find`, the plugin **tries first**. Only when the text is not there does it look for an earlier
  identical request, which is then a lost answer.
- When `replace` contains `find`, such as "a" to "a b", trying again would do it twice, so the earlier request is looked for first.

**Changed after the review of the pull request:** when the text is there again, the same request is refused instead of made again. The
review showed that the text can be another agent's new line, and that a retry after a lost answer then changed it. A longer `find` or
a revision makes the correction again. Text that overlaps itself, such as `| a |` in `| a | a |`, counts as twice.

**Two answers get a next step**, because agents follow them:

- After `"any"`, a warning says why `new_revision` is null, that adding or correcting exact text can use `"any"` again, and that
  anything else needs a read.
- A `REVISION_CONFLICT` on `replace_text` with a count of 1, or on `append_to_section`, adds `"expected_revision": "any"` to its
  recovery. One call then replaces a loop of reads.

### The rule that changes

Now: every write that can remove or replace text carries the revision the agent read. New: **every write that can remove or replace
text carries the revision the agent read, or the exact text it replaces, which must be in the note exactly once.** It is stated in
`AGENTS.md` (twice), `write-model.md` (twice), `concurrency.md`, and `open-decisions.md`.

## Part 2: reading notes

**Long notes.** When the text does not fit, the answer holds the first part, cut at a line, with the `content_range` that
`content_from` already gives. `truncated` and `omitted` stay as they are. The warning names the next `content_from` and mentions
`section`. All three such notes in the pilot were then read completely, so the first part was needed each time. If not even one
character fits, the answer is as today.

*Risk:* a client that ignores `truncated`, `omitted`, `content_range`, and the warning takes a part for the whole. `include=metadata`
is still the cheap way to look first.

**Numbers that are not.** Digits, an `e`, and digits, without a dot or a plus, are read as text. Tried with js-yaml 4.3.3: `85310e5`
stays text, and `1.5`, `12`, `0x1f`, and `1e+21` stay numbers. The schema used for *writing* does not change, or a hash
would lose its quotes and Obsidian would read it as a number.

*Known limit:* Obsidian's own index still holds the number, so `search_metadata` does not find the hash as text.

## Part 3: search

- **`pre_filter_stale`** is no longer sent by `search_metadata`, where it was always true. The field stays in the contract, and
  `search_text` still sends it when a tag or property filter ran. `unindexed`, the real count of notes that could be missing, stays.
- **Snippets** are cut around the longest word or phrase that was found, and in the text below the properties when it is there.
  Today it is the first hit of any word: a search for "no scores" showed "no" in "nobody", and the list of related notes.
- **Phrases:** words in double quotes must stand together, in that order. Line breaks and several spaces between them count as one
  space, because many notes are wrapped. A quote without a partner is an ordinary character, as today.

## Part 4: faster search while Obsidian is in the background

Text search hands control back to Obsidian after every 8 notes. Measured on 2026-12-26:

| | Window visible | Window hidden or minimized |
| --- | --- | --- |
| 100 pauses, test Obsidian 1.16.2 | 4 ms | 17 to 181 ms |
| 677 notes, 84 pauses, real vault, notes in memory | | 855 to 1,191 ms |
| Comparing 475 KB of text, outside Obsidian | 19 ms | |

So most of the time is spent waiting, not searching. The pause is in one injected function that every scan uses. It will pause only
when 10 ms have passed since the last real pause. That is still far under the 50 ms at which typing feels slow.

**It is only kept if it proves itself:** hidden and minimized, a search must be at least twice as fast, and with the window visible no
block may be longer than 50 ms. Otherwise it is dropped and the numbers are written down here.

**Dropped on 2026-12-26.** Five agents, 2,000 notes in memory, middle value in ms over several runs of 12 to 45 seconds:

| | Search before | Search after | Read a note before | Read a note after |
| --- | --- | --- | --- | --- |
| Visible | 150 to 185 | 120 to 142 | 12 to 17 | 19 to 22 |
| Hidden | 2,201 to 2,253 | 1,148 to 1,340 | 101 to 151 | 241 to 309 |
| Minimized | 1,594 to 2,150 | 797 to 936 | 95 to 152 | 238 to 250 |

Hidden, a search was less than twice as fast, and reading a note took two to three times as long, because a search gives way less
often. In front there was no block over 50 ms. One minimized run is left out: it was the first after a start, with notes read from disk.
Two runs that asked for a visible window are left out as well: they were as slow as hidden ones, probably because another window
covered it.

*Not included:* the first search after Obsidian starts stays slower, 4 seconds for 677 notes, because the notes come from the disk.
A saved index would fix that, and it is Phase 6.

## Part 5: wording, and one field

- `open_session`: a session ends after an hour unused, and every call extends it.
- `opened_by` in the answer of `open_session`: the session that opened it, or null. New and optional to read.
- `read_note`: with `section`, `total` is the end of that section.
- `max_response_bytes`: most bytes of content.
- `search_text`: phrases. `change_note`: when to use `"any"`.

**The tool list is at 19,985 of 20,000 bytes**, and every agent pays for it at every step. The limit stays, so each new word
replaces an old one. A test fails otherwise.

## Part 6: the pilot goes on

The prompt of the pilot is outside this repository. After the update it gets three changes, and the run continues where it stopped:

1. Correct your own row with `replace_text` and `"any"`.
2. No shell command may name a path in the vault, not even for sizes.
3. To check a contradiction, read the one section, not the whole note again.

## Tasks

| Task | What | Checked by | State |
| --- | --- | --- | --- |
| P-1 | `"any"` for `replace_text` in `service.ts`, with both orders of looking for an earlier request | Tests: 5 agents add and correct at once, nobody is refused, nothing lost; not there; twice; a count above 1; back and forth; a lost answer, also when `replace` contains `find`; the user typing in between; a reader, a folder limit, the templates folder; undo | done |
| P-2 | The two answers with a next step | Contract tests of the warning and the recovery | done |
| P-3 | First part of a long note | Contract tests: the parts joined are the whole note; a tiny limit; a note that fits is unchanged; several bytes for one character | done |
| P-4 | Hashes as text, in reading only | Unit tests with the values above, and `set_properties` still writes quotes | done |
| P-5 | `pre_filter_stale`, snippets, phrases | Unit tests: a hit only in properties, accents, a phrase over a line break, special characters in a phrase, a single quote mark | done |
| P-6 | Pause by time | Unit tests with a fake clock, then `task e2e:load` visible, hidden, and minimized, before and after | dropped, see part 4 |
| P-7 | `opened_by`, wording, and the size of the list | Contract tests, `task contract:check`, the size test | done |
| P-8 | Docs: the rule in all six places, `api-contract.md`, `search.md`, `agent-tools.md`, `known-issues.md`, `open-decisions.md`, `CHANGELOG.md` | `task docs:check` | done |
| P-9 | Real Obsidian: `task e2e:check` with the new cases, and a write load where agents add **and correct** in one note, over HTTP and MCP | No line lost, none twice, no correction given up | done: 680 changes by 5 agents, 112 answers lost on purpose, no conflict |
| P-10 | Release 0.2.0 | CI and the release run green, the published files are the tested ones | open |
| P-11 | The real vault: replace three plugin files with a backup, settings untouched. Then the pilot goes on | The request log: no conflict on corrections, fewer reads of the shared note than changes to it | open |

P-1 and P-2, P-3 and P-4, P-5, P-6, and P-7 with P-8 are a commit each, with the full gate. P-10 and P-11 only happen after the user
agrees to them.

## Risks

- **Replacing text without a revision is the riskiest change here.** The exact text, found once, protects it, and every change can be
  undone.
- **An undo in a busy note is still refused** once somebody has written after it. The agent can correct it back with `"any"`.
- **Updating ends all sessions.** The lead has to ask for the right to change notes again.
- **Going back to 0.1.0** is safe for notes and history. Agents that send the new forms get a refusal, and nothing is written.

## Not in this plan

`"any"` for other operations, merging edits, a copy command, a search index on disk, one format for tags.
