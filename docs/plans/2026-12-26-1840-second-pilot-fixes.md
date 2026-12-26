# Plan — fixes from the second pilot run, 0.2.1 and 0.3.0

Goal: agents make fewer calls that cannot work, and read less to find one note or a few lines.

**Status: 0.2.1 and 0.3.0 are built and not released. Part 6 is left out until a run shows the need.** 0.2.1 repairs, 0.3.0 adds. Nothing in `v1` is removed or renamed.

## What the run showed

A lead, five writers, and two checkers built 42 notes in a real vault with 0.2.0, on 2026-12-26. From the request log, the change
history, the pilot's own problem log, and its lead's answers to seven questions:

| | |
| --- | --- |
| Requests | 809 in 30 minutes, 6.7 MB of answers |
| Changes | 144, all saved, none outside the allowed folder. No conflict, no rate limit |
| The shared list | 53 changes by six agents, 14 of them corrections. The agent changed 38 times, once after 0.15 seconds. The lead read every line: none missing, doubled, or misplaced |
| Refusals | 3. Two asked for more than 50,000 bytes, one guessed a wrong path |

**The team target holds in real use, so nothing here touches how changes are saved.**

## Every wish and what happens to it

| # | Wish | Measured | Result |
| --- | --- | --- | --- |
| 1 | Say that 50,000 bytes is the most | 2 of 5 writers were refused once | **0.2.1**, part 1 |
| 2 | A blank line with `insert_before` | 2 notes needed a second change | **0.2.1**, part 2 |
| 3 | Show the result after a change with `"any"`, so nobody reads it back | 15 of 53 changes were read back within two minutes: 109 KB, under 2% | **0.2.1**, one sentence, part 3 |
| 4 | Find a note by its file name | 6 lists of 31 to 39 KB, 219 KB together. How many were for this is not known | **0.3.0**, part 5 |
| 5 | Get only the lines of a note that hold a text | The inventory was read 58 times, 565 KB, 8% of the traffic | **0.3.0**, part 6 |
| 6 | Colours listed as tags, `vault:delete` listed while delete is off, answers a little over `max_response_bytes` | No cost | Not changed. Two are known, and the limit is for the content, not the whole answer |

## 0.2.1

### Part 1: the most bytes one call can ask for

The tools give 50,000 as the default and do not say that it is also the limit. The text for `max_response_bytes` becomes
"Content bytes, at most 50000." in all nine tools that share it.

A number in the text can go stale, so it is put together from `MAX_BYTES_PER_RESPONSE`, not typed. The refusal stays as it is: it
names the limit, and both agents got it right on the next call.

### Part 2: `insert_before` keeps the blank line

Today the new text stands directly above the heading, also when the note had a blank line there. The change follows the note:

| Above the heading | New text | Result |
| --- | --- | --- |
| A blank line | Ends without one | A blank line is added after the new text |
| A blank line | Ends with one | As sent, no second one |
| Text, or nothing | Any | As today |

The line endings are the note's own. `append_to_section` and `insert_after` are not changed: nobody had a problem with them.

### Part 3: no need to read it back

The warning after `"any"` starts with "Saved as sent, so there is no need to read it back."

**This may not help.** The description of `change_note` already says it, and agents read back anyway. The next run shows it: fewer than
15 of 53. The lead asked for the changed lines in the answer instead. That is not done, because every change would then pay for text
its agent has just written.

### Part 4: a merge title is checked before the merge

The title of pull request 13 had no scope. CI checks commits, not titles, so it was found on `main`, where it stopped the release and
needed an exception that stays for good. On a pull request, CI now checks the title too, in the quick checks, through a contract
`commit:title`. The title is written by whoever opens the request, so it goes in as an environment variable and never into the
script text.

## 0.3.0

### Part 5: find a note by its file name

`search_metadata` takes `name`: part of the file name without `.md`. Letter case and accents do not count, as in text search.

- It reads no files, and it works together with folder, tags, and property.
- A note that Obsidian has not indexed yet is found too, because the name comes from the list of files.
- The cursor and the stored answers have to know the name. Otherwise page two could belong to another question.
- An empty name is refused. Leaving it out lists everything, as today.
- `NOTE_NOT_FOUND` sends an agent to `search_text` with the file name today, which reads files and finds only notes that hold the name in
  their text. It will point to `search_metadata` with `name`.

### Part 6: only the lines that match

`read_note` takes `lines_with`: words and quoted phrases with the rules of `search_text`, compared line by line. The answer:

- `lines`: the text of each line that matches, and the character where it starts, which `content_from` takes
- `lines_total`: how many match, also when not all fit
- No `content`, so nobody can take single lines for the whole note. `revision` as always

| Question | Decision | Why |
| --- | --- | --- |
| A new tool? | No, one more field of `read_note` | A tool costs every agent 300 bytes or more at every step |
| Together with `section`? | Yes | "The rows about X in part D" |
| With `content_from` or `include`? | Refused, like `include` with `section` today | They ask for something else |
| What is a line? | Up to the line break, so a table row or a whole paragraph | That is how notes are written in Obsidian |
| More than fits? | `truncated`, the reason in `omitted`, and a warning to use more words or a section | An answer that is not complete says so |
| Nothing matches? | An empty list and 0, not an error | It is an answer |
| Is it proof that a text is there once? | No, it ignores letter case and accents. `replace_text` with a count is exact | |

**What it can save:** a row of the inventory had 340 bytes in the middle, and one read of it 6,900. Ten rows would have been half of
that. The lead supposes that many reads were for a few rows, and the log cannot show it. So at best a few percent of all traffic, and
**this is the part to leave out if something has to go.**

## The size of the tool list

It is at 19,964 of 20,000 bytes, and every agent pays for it at every step. The limit stays. Measured on today's list:

| Change | Bytes |
| --- | --- |
| "Content bytes, at most 50000." in nine tools | +63 |
| The text of `session` in 17 tools: "Yours, once you have one." for "Your session id, once you have one." | −160, if all 17 use it |
| `name` and its mention in `search_metadata` | about +80 |
| `lines_with` | about +120 |

That ends just above the limit, so part 6 has to replace about 70 bytes more. The shorter `session` text is the only one that could
confuse an agent. `task e2e:eval` with real agents, before and after, shows whether anybody opens a second session or leaves it out.

## Tasks

| Task | What | Checked by | State |
| --- | --- | --- | --- |
| S-1 | The most bytes, and the shorter `session` text | The size test, a test that the number is the real limit, `task contract:check`, `task e2e:eval` with agents before and after | done: the list has 19,874 bytes. 24 runs before and 24 after: all passed, 24 sessions opened each time, and all 26 later calls named theirs |
| S-2 | `insert_before` | Unit tests for each row of the table, Windows line endings, first heading of a note, undo | done |
| S-3 | The sentence after `"any"` | The contract test of the warning | done. Whether it helps, the next run shows |
| S-4 | `commit:title` in the Taskfile, `REQUIRED_TASKS`, and CI | A title without a scope is refused, one with quotes and `$( )` is only text, and Dependabot is left out as today | done. The number that a squash merge adds is checked with it, and correcting a title starts a new run |
| S-5 | Docs, `CHANGELOG.md`, `task e2e:check` with a case for S-2, version 0.2.1 | `task verify`, `task e2e:check` | done, in Obsidian 1.16.2 |
| S-6 | Release 0.2.1 | Every run on its commit is green, and the published files are the tested ones | dropped: 0.3.0 holds it |
| S-7 | `name` in `search_metadata`, and the hint of `NOTE_NOT_FOUND` | Schema first. Tests: accents, letter case, with folder and tag, a note not indexed, two pages, two names one after the other, empty | done: the list has 19,965 bytes. A name sent with `.md` works too, and all refusals for a missing note have the hint |
| S-8 | `lines_with` in `read_note` | Schema first. Tests: phrase, section, Windows line endings, accents before the match, too many lines, none, a refused combination, the offset used in `content_from` | waits for question 1 |
| S-9 | Docs, `CHANGELOG.md`, `task e2e:check` with both, the load test with five agents, version 0.3.0 | `task verify`, `task e2e:check`, `task e2e:load` | done without part 6: 186 checks, and five agents over MCP with 95% of note reads within 38 ms and no freeze |
| S-10 | Release 0.3.0 | As S-6 | open |

S-1 to S-5 are one pull request, S-7 and S-9 or S-7 to S-9 another. Each is reviewed before the merge. **Pushing, merging, releasing, and
the real vault each need the user's yes.** Updating the real vault ends all sessions there, so one update to 0.3.0 can replace two.

## Risks

- **A shorter `session` text** could make agents lose their session. It is measured, and goes back if it does.
- **`insert_before` writes one line break more than 0.2.0** in notes with blank lines. Only the text of new changes differs, and undo is
  exact as before.
- **`lines_with` shows lines without their surroundings.** An agent could judge a row without its table head. The start position lets it
  read on from there.

## Open for the user

1. Part 6 now, or only after a run that shows the need? Built as suggested, without part 6: build part 5 first, and part 6 in the same release only if the run after
   0.2.1 still reads one note many times for a few lines.
2. Both releases to the real vault, or only 0.3.0? Suggested: only 0.3.0, unless a run is planned in between.

## Not in this plan

A search index on disk, text in the answer to a change, `"any"` for other operations, one format for tags, and the window that the test
Obsidian lost twice, which is in [known-issues.md](../known-issues.md).
