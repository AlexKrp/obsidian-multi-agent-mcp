# Tasks and tables with Dataview

With the [Dataview](https://community.obsidian.md/plugins/dataview) plugin, an agent can answer questions about many notes at once:
what is overdue, which project has the most hours, which books you rated best. It asks Dataview instead of reading every note.

You ask in plain words. The agent writes the query, so you do not have to know Dataview's language.

## Set it up

1. In Obsidian, open **Settings**, **Community plugins**, **Browse**. Find **Dataview**, install it, and enable it. Leave its
   JavaScript queries off. Agents do not use them.
2. Open the settings of **Multi-Agent MCP**. Under **Features**, switch on **Dataview queries**.
3. Connect your agent again, or start a new chat. Until then it does not know the new tool.

A `reader` credential is enough to ask. To tick or change a task, the agent also needs **Change notes** and a
[`writer` credential](agents-and-rights.md).

## What Dataview can read

| In your note | Example |
| --- | --- |
| Tasks | `- [ ] Call the printer` |
| A date or another field in a task | `- [ ] Call the printer [due:: 2026-12-15]` |
| Properties at the top of the note | `status: active` |
| Fields in the text | `Hours:: 12` |
| What Obsidian knows anyway | Folder, tags, links, file name, and when the note was changed |

**Write dates as year, month, day**, such as `2026-12-15`. Dataview does not understand others as dates.

Use the same field name everywhere. `due` in one note and `deadline` in the next are two different fields.

## Try it

Create a folder `Try Dataview` with these two notes.

`Garden`:

```markdown
---
status: active
---
Hours:: 5

- [ ] Order seeds [due:: 2020-03-01]
- [ ] Repair the fence [due:: 2099-05-01]
- [x] Clean the shed [due:: 2020-02-01]
```

`Kitchen`:

```markdown
---
status: paused
---
Hours:: 8

- [ ] Choose the tiles [due:: 2020-04-10]
- [ ] Ask for a price
```

| Ask | The answer should be |
| --- | --- |
| Which tasks in "Try Dataview" are overdue? | Order seeds, and Choose the tiles |
| How many hours do the notes in "Try Dataview" have together? | 13 |
| Which project in "Try Dataview" is paused? | Kitchen |
| Tick "Order seeds" in "Try Dataview" | The box in Garden is ticked. Needs a `writer` |

Delete the folder when you are done.

## Ask well

- **Name a folder or a tag.** "Overdue tasks in Projects" is faster than "all my overdue tasks".
- **Name the field, if you know it.** "Sort by `deadline`" leaves nothing to guess.
- **Long lists come in parts.** An answer holds at most 200 rows. The agent is told when something is missing, and asks again for the
  rest.

## Good to know

- **A query never changes a note.** It also cannot run JavaScript or load anything from the web.
- **A slow query makes Obsidian stand still while it runs.** With 10,000 tasks that can be half a second. A very bad query can
  freeze Obsidian until you restart it. Your notes are not harmed.
- **Several agents take turns.** One query runs at a time, and Obsidian gets a break after each, as long as the query took, but at most five seconds. With many
  tasks and several agents, an answer can take some seconds.
- **What you just typed** is found about two seconds later, when Obsidian has saved the note.
- **In an older Obsidian,** seen in 1.13.4, a query can miss a line that an agent wrote just before. It was not seen in 1.16.2.
- **Tested with Dataview 0.5.68.** After an update of Dataview, something may stop working. The agent then says so.

## If something is missing

| What you see | Why, and what helps |
| --- | --- |
| The agent does not use Dataview | Is the switch on, and did you connect the agent again? It may also read the notes itself, which is right for a few notes |
| `INTEGRATION_UNAVAILABLE` | Dataview is missing, off, or still reading your vault. Wait a moment after starting Obsidian |
| A task is not found | Look at the spelling of the field and of the date. A name such as `Due date` is written `due-date` in a query |
| A note is missing from a table | Dataview leaves out a row when a calculation fails for it, such as adding a word to a number, and does not say so |
| `RATE_LIMITED` | Other queries were in front for more than ten seconds. Ask for a smaller folder |

Without Dataview, agents can still find tasks by reading and searching notes. It takes them more steps.
