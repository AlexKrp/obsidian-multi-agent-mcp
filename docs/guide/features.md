# Features

## Always there

An agent with any credential can:

- **Read** a note, or only one section of it
- **Search** by words, and by file name, folder, tag, or property
- **Follow links** from a note and to it
- **Look around:** folders, tags, and property names
- **Find the daily note**, if Obsidian's own Daily notes plugin is on

## Switches

Everything else is off until you switch it on in the plugin's settings, under **Features**.

| Switch | What agents can do then | Also needed |
| --- | --- | --- |
| Context assembly | Get a note together with parts of the notes linked with it, in one step | |
| Open notes | See which notes you have open, and open one for you | |
| Semantic search | Find notes by meaning, and related notes | The Smart Connections plugin |
| Change notes | Create, edit, and move notes | A `writer` or `lead` credential |
| Delete notes | Delete notes | Change notes |
| Templates | Create notes from your templates | Change notes, and the Templater plugin |

**Command execution**, **Dataview queries**, **Change events**, and **Legacy API adapter** are not built yet.

### Context assembly

Good for questions about a project with many linked notes. The agent needs fewer steps to understand a note and what
surrounds it.

> Read "Projects/Relaunch" with everything around it, and tell me what is still open.

### Open notes

Lets you say "this note". Opening a note changes what is on your screen and where your typing goes.

> Summarize the note that I have open.

### Semantic search

Finds notes that say the same in other words. Install [Smart Connections](https://community.obsidian.md/plugins/smart-connections),
wait until it has read your vault, then switch this on.

If you set Smart Connections to an online model, the text that agents search for is sent there. New and very short notes may be
missing from its index.

> Find notes about being tired of meetings, whatever words I used.

### Change notes

The agent can add text, change a section or a property, tick a task, create a note, and move one.
Every change is recorded, and [you can undo it](undo-and-history.md).

Moving a note does not update the links to it. The agent is told how many notes link there.

> Add "Call the printer" to the tasks in "Projects/Relaunch".

### Delete notes

A deleted note goes to the trash that you chose in Obsidian, and you can undo it. Switch this on only when you need it.

### Templates

The agent creates a note from one of your Templater templates and answers the questions that the template asks.

**Templates can run code.** Agents can use only the ones in your templates folder, and cannot change that folder while this
switch is on. Look through your templates before you switch it on. A template whose script writes other files cannot be used.

> Create a meeting note from my "Meeting" template for tomorrow's call with the printer.
