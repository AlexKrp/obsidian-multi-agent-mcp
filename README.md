# Multi-Agent MCP

**Give your AI agents a safe way into your Obsidian vault.** They search and read your notes, fill in your Templater templates by
themselves, and work as a team without overwriting each other. And you can undo what they change.

[![Release](https://img.shields.io/github/v/release/AlexKrp/obsidian-multi-agent-mcp)](https://github.com/AlexKrp/obsidian-multi-agent-mcp/releases/latest)
[![CI](https://github.com/AlexKrp/obsidian-multi-agent-mcp/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/AlexKrp/obsidian-multi-agent-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/AlexKrp/obsidian-multi-agent-mcp)](LICENSE)

[**Install**](https://community.obsidian.md/plugins/multi-agent-mcp) · [Quick start](#quick-start) ·
[User guide](docs/guide/README.md) · [Changelog](CHANGELOG.md)

## Why this one

- **Your templates work without you.** The agent answers what a Templater template asks. No window pops up, and nobody has to click.
- **Made for a team.** Up to five agents can read and write at once. If a note changed since an agent read it, an edit that could
  overwrite the change is refused, and the agent reads again.
- **Undo built in.** The settings show who changed what, and you can take a change back there, as long as the note was not changed again.
- **You decide what is allowed.** Agents can only read until you allow more. Give each its own credential, and revoke it at any time.
- **Local and private.** It runs inside Obsidian and listens only on your computer. No account and no telemetry.
- **Careful with tokens.** Agents can read one section in place of a whole note. Answers have a size limit and say what was left out.

## Templates that fill themselves in

Many Templater templates ask questions: which project, who was there, what was decided. Normally that opens a window and waits for
you. Here the agent gets the questions and answers them.

You say:

> Create a meeting note from my "Meeting" template for the call with the printer. Kim and Noa were there. We took the recycled
> paper, 120 g, and the proofs arrive on Friday. Noa sends the files to the printer.

1. **The agent picks the template.** The plugin runs it and returns all its questions at once, with the choices of each list:

   ```json
   [
     { "question": "Which project?", "choices": ["Relaunch", "Newsletter", "Office move"] },
     { "question": "Who was there?" },
     { "question": "What was decided?" },
     { "question": "Who sends the files, and to whom?" }
   ]
   ```

2. **The agent answers them in one go,** and the note is there, with your properties, links, and layout:

<img src="https://raw.githubusercontent.com/AlexKrp/obsidian-multi-agent-mcp/main/docs/guide/images/template-note.png" width="600" alt="The finished meeting note in Obsidian, with its properties, a link to the project, the decision, and the next step">

Your own template scripts can ask questions too. In a test, five Claude agents started together, and each filled in a template with
three questions. All five notes were exactly right, each within 4 to 6 seconds.

Needs the [Templater](https://community.obsidian.md/plugins/templater-obsidian) plugin and the "Templates" switch. Templates can run
code, so [read this first](docs/guide/features.md#templates).

## See what they do, and take it back

<img src="https://raw.githubusercontent.com/AlexKrp/obsidian-multi-agent-mcp/main/docs/guide/images/sessions-and-undo.png" width="700" alt="The plugin's settings, with two live sessions and what each one did, and a recent change with an undo link">

The settings list every agent at work, how much it read and changed, and the recent changes. Click a change to undo it, or the cross to
end a session. [More about undo and history](docs/guide/undo-and-history.md)

## Quick start

You need Obsidian 1.15.1 or newer on a computer. The plugin is still young, so try it on a copy of your vault first.

1. Open the [plugin's page](https://community.obsidian.md/plugins/multi-agent-mcp), press **Add to Obsidian**, then install and
   enable it. You can also [install it by hand](docs/guide/getting-started.md#1-install-the-plugin).
2. In the plugin's settings, switch on **Enable MCP**.
3. Under **New credential**, enter a label, keep the role `reader`, and press **Copy MCP client config**. Save the text as a file
   outside your vault and any project. It holds a secret token.
4. Start Claude Code with it, and keep Obsidian open:

```sh
claude --mcp-config /path/to/that-file.json
```

Then ask something like "What did I write about the relaunch?"

To let an agent write, [switch on changes and create a `writer`](docs/guide/getting-started.md#4-let-it-change-notes).

## What agents can do

**From the start:** read notes, search them, follow links, look through folders, tags, and properties, and find the daily note.

**When you switch it on,** under **Features** in the settings:

| Switch | Lets agents | Try |
| --- | --- | --- |
| Change notes | Create, edit, and move notes, with a `writer` or `lead` credential | "Add 'Call the printer' to the tasks in Projects/Relaunch" |
| Templates | Create notes from your Templater templates, together with "Change notes". Needs [Templater](https://community.obsidian.md/plugins/templater-obsidian) 2.25.0 or newer | "Create a meeting note from my Meeting template" |
| Semantic search | Search by meaning and find related notes. Needs [Smart Connections](https://community.obsidian.md/plugins/smart-connections) 4.7.2 or newer | "Find notes about being tired of meetings, whatever words I used" |
| Dataview queries | Find tasks, and sort, compare, and add up the fields of your notes. Needs [Dataview](https://community.obsidian.md/plugins/dataview) 0.5.68 or newer | "Which tasks in Projects are overdue?" [Set it up](docs/guide/dataview.md) |
| Context assembly | Get a note and its links in one answer | "Read Projects/Relaunch with everything around it" |
| Open notes | See which notes you have open, and open one for you | "Summarize the note that I have open" |
| Delete notes | Move notes to the trash, together with "Change notes" | "Delete the note Inbox/Old draft" |

**With a team:** one agent can lead, and give each helper its own rights, such as only reading, or changing notes in one folder.
[Set up a team](docs/guide/teams.md)

## User guide

- [Get started](docs/guide/getting-started.md), step by step, up to the first change
- [Agents and their rights](docs/guide/agents-and-rights.md): the roles, what no agent can do, and how to stop one
- [Features](docs/guide/features.md): what each switch does
- [Tasks and tables with Dataview](docs/guide/dataview.md): set it up, try it, and what to know
- [A team of agents](docs/guide/teams.md): one agent that leads helpers with fewer rights
- [Undo, history, and logs](docs/guide/undo-and-history.md)
- [Problems and answers](docs/guide/troubleshooting.md)

## How it is tested

Before a release that changes how the plugin works, it runs in a real Obsidian 1.16.2 with the real Templater, Smart Connections, and
Dataview. Version 0.6.0 also ran with the oldest versions it supports: Obsidian 1.15.1 and the plugin versions named above. Teams of up to
five agents are tested from time to time, not before every release. So far all of that is on macOS with Claude Code. Other MCP clients that
connect over HTTP should work, but are not tested, and neither are Windows and Linux.
[Tell us](https://github.com/AlexKrp/obsidian-multi-agent-mcp/issues/new/choose) how it goes there.

## Network and files outside the vault

- **Network:** the plugin contacts no remote service. It has no telemetry, ads, or updates of its own, and needs no account.
  It only answers programs on your computer, at `127.0.0.1`. An AI agent you connect may send what it reads to its own provider, and
  Smart Connections sends text to an online service if you chose an online model there.
- **Inside Obsidian:** the plugin uses the list of all your notes, for search and folders. It writes to the clipboard when you press a
  copy button, and never reads it.
- **Files outside the vault:** the change history, with the text needed for Undo, and the request log are kept in your user's
  application data folder, under `multi-agent-mcp`. There they are not synced with the vault, and agents cannot read them as
  notes. On macOS that is `~/Library/Application Support/multi-agent-mcp`.

## What it does not do

- Run Obsidian commands, or JavaScript through Dataview.
- Read or change files that are not notes. They are only listed.
- Work on mobile, or for other computers on your network.

## Use it over HTTP

Switch on **Enable the REST API**, create a credential, and open a session with it. The session's token is the
one that reads the vault:

```sh
curl -X POST http://127.0.0.1:27124/v1/sessions -H "Authorization: Bearer $CREDENTIAL" \
  -H 'Content-Type: application/json' -d '{"name":"my script"}'
curl http://127.0.0.1:27124/v1/folder -H "Authorization: Bearer $SESSION"
```

Every route is described in [api/openapi.json](api/openapi.json) and explained in the
[API contract](docs/internal/api-contract.md).

## Help and problems

Look at [problems and answers](docs/guide/troubleshooting.md) and the [known issues](docs/internal/known-issues.md) first, then
[open an issue](https://github.com/AlexKrp/obsidian-multi-agent-mcp/issues/new/choose). Report a vulnerability privately, as
[SECURITY.md](SECURITY.md) says. Pull requests are welcome.

## Develop

You need [Node.js](https://nodejs.org), [Task](https://taskfile.dev), and, to commit,
[Betterleaks](https://github.com/betterleaks/betterleaks) 2. `task deps:node` and `task build` make the same
three files. `task contracts:list` shows everything this repository can do. Start with [CONTRIBUTING.md](CONTRIBUTING.md) and
the [documentation index](docs/internal/README.md).

## License

[MIT](LICENSE). Not affiliated with Obsidian.
