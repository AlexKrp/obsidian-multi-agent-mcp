# Semantic search and templates with five agents at once

**Question:** do semantic search and templates hold when a whole team uses them at the same time?
**Answer:** yes, in the isolated Obsidian with 206 generated notes. No wrong answer, no lost or mixed-up note, no freeze.

Measured on 2026-12-27 with version 0.3.0, Obsidian 1.16.2, Smart Connections 4.7.2 with its local default model, and Templater
2.27.0, over MCP. All agents shared one `writer` credential, each with its own session.

## Five scripted clients

| What | Result |
| --- | --- |
| 20 questions that share few words with the note they ask about | The right note came first every time |
| 20 searches for related notes | All answered |
| 20 notes from a template with three questions | Every question listed in the first refusal, every note exactly as expected |
| Five agents create the same note from a template | One succeeded, four got `REVISION_CONFLICT`, the note is whole |
| Window blocked for over 50 ms | Never |

| Step | Middle | Slowest |
| --- | --- | --- |
| Search by a question | 214 ms | 467 ms |
| Related notes | 276 ms | 336 ms |
| First call of a template, which lists the questions | 71 ms | 188 ms |
| Plan with the answers | 14 ms | 30 ms |
| Apply | 82 ms | 146 ms |

## Five Claude agents

Claude Sonnet 5.6, all started together. Each had to find a code by meaning and write a note from the template with it. All five
notes were exactly right, in 4 to 6 seconds and two or three calls each, for 0.37 USD together.

## Seen

Smart Connections does not index notes under 200 characters by default. A search for such a note returns other notes, with a
warning that one note is not in the index.

## Not tested

An online embedding model, a large vault with several agents, and other versions of Obsidian or of the two plugins. The script was
written for this run and is not in the repository.
