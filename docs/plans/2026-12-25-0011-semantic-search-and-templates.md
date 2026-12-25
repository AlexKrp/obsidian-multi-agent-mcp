# Plan — semantic search and templates

Goal: agents search by meaning, find related notes, and create notes from the user's own templates.

**Status: done 2026-12-25**, on the user's request. Smart Connections and Templater do the work, so this
plugin gains no dependency of its own.

## Decisions

| Question | Decision | Why |
| --- | --- | --- |
| Who computes meaning? | The Smart Connections plugin. Closes [open decision 4](../open-decisions.md) | The user has it, its default model runs on the computer, and its index is kept up to date already |
| One tool or two? | One, `search_semantic`, given a `query` or a note as `related_to` | Both answer "what is close to this", with the same result |
| What does a result point at? | The best section: its heading, and an `offset` for `content_from` | An agent reads that section, not the whole note |
| What if the note changed after it was indexed? | The result says `stale` and has no snippet | A snippet cut from old line numbers would show the wrong text |
| How do templates run? | A new operation in `plan_changes`, `create_from_template`. The text is made while planning | The agent sees the result as a diff, and apply and undo work as for every other change |
| Which templates? | Only notes in the folder set in Templater, never text from the agent | A template is a program. Who writes one runs code on the user's computer |
| Can an agent write a template and then run it? | No. While the switch is on, agents cannot change that folder | Otherwise the rule above means nothing |
| Template functions that move or create files, or ask the user something | Refused, by name | They could not be previewed or undone, or would wait for a person |

## Found on the way: agents could run code

With "Trigger Templater on new file creation" on in Templater, a note created by an agent ran as a template.
Reproduced in the lab: `<%* tR+=6*7 %>` became `42`. Notes this plugin creates are now put on Templater's own
list of files to leave alone.

## Tasks

| Task | What | State |
| --- | --- | --- |
| S-1 | Keep Templater away from notes agents create | done |
| S-2 | `create_from_template` | done |
| S-3 | `search_semantic` | done |
| S-4 | Checks in real Obsidian with both plugins, and one agent run | done |
| S-5 | Docs | done |

## Results

- `task e2e:check`: all 94 questions pass in Obsidian 1.15.1 with Templater 2.27.0 and Smart Connections 4.7.2.
- The lab found a hole the unit tests had missed: the guard asked whether Templater was listed as enabled, and
  Obsidian can run a plugin that is not. It now asks whether Templater is running.
- One Claude Code agent (Opus 5.6) was asked what to do "when our website is unreachable", and for a note about it
  from the meeting template. It took 13 turns, 20 seconds, and $0.25. Its word search for "website" found nothing;
  `search_semantic` found the note at once.

## Trial on a copy of a real vault, 2026-12-25

580 notes, 21,000 indexed sections, 38 templates, Templater 2.25.0. The copy was deleted afterwards. What it showed:

| Found | Done |
| --- | --- |
| 34 of 38 templates were refused, because they ask something | Agents can answer. 36 work now. The other two write files themselves and stay refused |
| With answers, a script could have created notes while planning | The writing functions of `tp.app` are refused |
| Each semantic search froze Obsidian for 0.6 seconds | The search works in slices of 12 ms |
| A date without quotes came back as null | It comes back as the note writes it |
| Over MCP, a note with an empty property could not be read, because null matched the published schema twice | The schema says "any of". All 579 notes were read through the official client |

- One agent answered a question from the notes and wrote a runbook from a template that asks two things. It took
  35 turns, 68 seconds, and $1.52, and met the date and null faults above.
- `task e2e:check` passes with the new questions.
- Not tested: an online model in Smart Connections, several agents searching at once, a much larger vault, and other
  versions of Obsidian or of the two plugins.
