# Features

## Always there

An agent with any credential can:

- **Read** a note, or only one section of it
- **Search** by words, and by file name, folder, tag, or property
- **Follow links** from a note and to it, also links in properties, and find broken ones
- **Look around:** folders, tags, and property names
- **Find the daily note**, if Obsidian's own Daily notes plugin is on

## Switches

Everything else is off until you switch it on in the plugin's settings, under **Features**.

| Switch | What agents can do then | Also needed |
| --- | --- | --- |
| Context assembly | Get a note together with parts of the notes linked with it, in one step | |
| Open notes | See which notes you have open, and open one for you | |
| Semantic search | Find notes by meaning, and related notes | [Smart Connections](https://community.obsidian.md/plugins/smart-connections) 4.7.2 or newer |
| Change notes | Create, edit, and move notes | A `writer` or `lead` credential |
| Delete notes | Delete notes | Change notes |
| Templates | Create notes from your templates | Change notes, and [Templater](https://community.obsidian.md/plugins/templater-obsidian) 2.25.0 or newer |
| Dataview queries | Find tasks, and sort, compare, and add up the fields of your notes | [Dataview](https://community.obsidian.md/plugins/dataview) 0.5.68 or newer |

When one of these plugins is missing, too old, or switched off, the settings show a row such as **Get Templater** below the switch. Click it to
open the page where you can install it.

**Command execution**, **Change events**, and **Legacy API adapter** are not built yet.

One more switch is not about what agents can do, but how fast: **Full speed in the background**, under **Server**. [When it helps, and what it
costs](troubleshooting.md#searching-is-slow)

### Context assembly

Good for questions about a project with many linked notes. The agent needs fewer steps to understand a note and what
surrounds it.

> Read "Projects/Relaunch" with everything around it, and tell me what is still open.

### Open notes

Lets you say "this note". Opening a note changes what is on your screen and where your typing goes.

> Summarize the note that I have open.

### Semantic search

Finds notes that say the same in other words. Install [Smart Connections](https://community.obsidian.md/plugins/smart-connections),
open its **Connections** view once, wait until it has read your vault, then switch this on.

If you set Smart Connections to an online model, the text that agents search for is sent there. New and very short notes may be
missing from its index. Since version 4.7.3, Smart Connections loads its index only when it is
needed, so the first search after Obsidian starts can take some seconds.

> Find notes about being tired of meetings, whatever words I used.

### Change notes

The agent can add text, change a section or a property, tick a task, create a note, and move one.
Every change is recorded, and [you can undo it](undo-and-history.md).

Moving a note does not update the links to it. The agent is told how many notes link there.

> Add "Call the printer" to the tasks in "Projects/Relaunch".

### Delete notes

A deleted note goes to the trash that you chose in Obsidian, and you can undo it. Switch this on only when you need it. An agent also needs it to
undo a note that it created, because that deletes the note.

### Templates

The agent creates a note from one of your Templater templates and answers the questions that the template asks. No window opens, so
you do not have to be there.

While this switch is off, agents are not told about templates. An agent that is already connected sees the change after it
connects again.

![A meeting note that was made from a template with four questions](images/template-note.png)

How it goes:

1. The agent chooses the template. The plugin answers with every question it found, and the choices of each list.
2. The agent takes the answers from what you said or from your notes, and sends them together.
3. The note is created, and [you can undo it](undo-and-history.md). If a question depends on an earlier answer, the agent is asked again.

Text questions and pick-lists work (`tp.system.prompt` and `tp.system.suggester`), also when your own scripts ask them. Lists where you
pick several things (`tp.system.multi_suggester`) and templates that read the clipboard do not.

**To find the questions, the template first runs with made-up answers.** That text is thrown away. But if your own script calls a web
address or another program directly, it does so with those answers too.

**Templates can run code.** Agents can use only the ones in your templates folder, and cannot change that folder while this
switch is on. Look through your templates before you switch it on. A template whose script writes other files cannot be used.

> Create a meeting note from my "Meeting" template for tomorrow's call with the printer. Ask me if you do not know
> an answer.

### Dataview queries

The agent asks your [Dataview](https://community.obsidian.md/plugins/dataview) plugin. That way it finds tasks and fields such as
`Due:: 2026-01-05`, compares and sorts them, and adds them up, without reading every note. Install Dataview, then switch this on.
[Set it up and try it](dataview.md)

A query never changes a note. To tick a task that it found, the agent also needs **Change notes**.

**A slow query can freeze Obsidian** until you restart it. The agent has to name a folder or tag, which makes that rare, but
cannot rule it out. Your notes are not harmed by it.

While this switch is off, agents are not told about Dataview. An agent that is already connected sees the change after it
connects again.

> Which tasks in "Projects" are overdue? Sort them by date.
