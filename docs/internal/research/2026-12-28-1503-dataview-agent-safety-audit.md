# Is the Dataview tool safe for agents and teams?

An audit of `query_dataview` before it is published, asked for by the user on 2026-12-28: tokens, loops, and a team of up to five agents.
In real Obsidian 1.16.2 with Dataview 0.5.68, on 2,000 notes with 10,000 tasks, over MCP, and with real Claude Code.

**Answer: yes, after seven fixes.** The two worst: one agent could hold Obsidian still the whole time, and one of five agents got an answer from a
nearly empty index.

## Found and fixed

| # | What happened | Measured before | Now |
| --- | --- | --- | --- |
| 1 | Nothing slowed an agent that repeats a slow query. Each cost it one file read, however long Obsidian stood still | Obsidian held 100% of 8 seconds, by one agent | One query at a time, agents in turn, then a rest as long as the query took. 52%, with one agent and with five |
| 2 | With several agents asking while Dataview starts, one was answered too early. "The same notes are missing as a moment ago" was taken for "stuck", and another agent had just looked | An answer with 1,992 of about 2,000 notes missing, with a warning | Stuck means the same notes for 5 seconds. No such answer in 20 calls |
| 3 | A query that waits looked at every note again and again, which slowed Dataview's first pass | Five clients without a pause: still 1,734 notes left after 20 s | No wait with more than 50 notes missing. Ready after 5 s, with clients that wait as told |
| 4 | A row larger than any answer gave no rows and no advice | `TABLE rows ... GROUP BY`: 336 KB in one row | A warning with the size, and what to ask for instead |
| 5 | A folder that does not exist looks like "nothing found" | No rows, no warning | The warning names it |
| 6 | The warning about a repeated call never came when a refusal names a waiting time, because the time differs | Found in the code, and a test now covers it | A refusal is compared by its code. For every tool |
| 7 | Only the first line of a task was sent. Found by the questions before this audit | A due date lost, an overdue task missed | The column `more` |

## A fix that made it worse

The first fix for number 1 charged the time of a query to the read budget and refused the next one. **Agents cannot wait.** Told to come back in
3 seconds, Claude Code asked again at once, or spent calls on other tools. Refused were also plain reads, of teammates too.

Five agents at once, the same three questions about the whole vault:

| | Refuse | Make the server wait |
| --- | --- | --- |
| Right | 15 of 15 | 15 of 15 |
| Calls for the hard question | 34 to 45 | 8 to 13 |
| Refusals | 120 | 5 |
| Cost of all 15 | 1.95 USD | 0.68 USD |

**The lesson holds for every tool: a refusal with a waiting time costs an agent a step each time. Where the wait is short, wait on our side.**

## Checked, nothing to fix

- **Size.** Rows count against `max_response_bytes`, 50,000 at most, and 200 rows. `TABLE file` for 2,000 notes stopped at 52 KB. The tool list has
  21,025 bytes with everything on.
- **Repeated calls** get a warning the third time.
- **Advice.** Each refusal names the place, the step, or the rule. In the last 36 agent runs no refused call was sent again unchanged, but for
  `RATE_LIMITED`.
- **Own writes.** Five agents, twice 40 rounds of adding, finding, and ticking a task in one shared note: none lost, `behind` always 0. The longest
  freeze was 50 ms and 106 ms.
- **Writes in general.** `task e2e:load -- --writes --transport mcp`: 416 changes, 468 conflicts, none lost, no freeze.
- **Loops.** The tasks of `task e2e:eval` that tempt an agent into circles, and the three with Dataview: 21 of 21, no call repeated.
- **The user guide.** Claude Code got its four questions about its two sample notes right.
- **Rights.** A `reader` cannot tick a task. `csv(` sent no web request.
- `task e2e:check`: 222 of 222 in Obsidian 1.16.2 and 1.13.4.

## What stays

- **One bad query can still freeze Obsidian** until a restart. Turns help against many queries, not against one. Accepted by the user, see
  [security.md](../security.md#dataview-queries).
- **Rows whose calculation fails vanish without a word.** Dataview does not count them.
- **A field that does not exist** cannot be told from one that is empty. Neither can a tag.
- **A hard question over a whole large vault takes a team a minute** when all five ask at once.
- `task e2e:check` stopped once in four runs, before any Dataview check: Obsidian's command line did not answer when the script created a template.
  Not seen again.
- Dataview gets several times slower when it is switched off and on again in one session. That is its own doing, and a restart of Obsidian helps.

Not checked: more than five agents, a minimized window, Windows and Linux, other clients than Claude Code, and another version of Dataview. The scripts
were temporary, except for the `task` commands.
