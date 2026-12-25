# Agentic Obsidian API

An Obsidian plugin that lets AI agents work with your vault, over MCP or HTTP. Agents can look around, search,
read, and, if you allow it, change notes. Every change is planned first, never overwrites a newer edit it can
see, and can be undone from the settings tab.

It runs inside Obsidian on your computer and listens only there. Nothing works until you switch it on.

**State:** not released. Tested with Obsidian 1.15.1 on macOS and with Claude Code. Try it on a copy of your
vault first.

## Install

You need Obsidian 1.13 or newer on a desktop, [Node.js](https://nodejs.org), and [Task](https://taskfile.dev).

```sh
task deps:node
task build
```

Copy `main.js`, `manifest.json`, and `styles.css` to `.obsidian/plugins/agentic-obsidian-api/` in your vault.
Restart Obsidian and switch on **Agentic Obsidian** under Settings, Community plugins.

## Connect Claude Code

1. In the plugin's settings, switch on **Enable MCP**.
2. Under **New credential**, enter a label and choose a role: `reader`, or `writer` to change notes.
3. Press **Copy MCP client config** and save the text as a file outside any project. It holds a secret token.
4. Start Claude Code with it:

```sh
claude --mcp-config /path/to/that-file.json
```

Then ask something like "What did I write about the relaunch?"

## Switches

All are off until you switch them on, under **Features** in the settings.

| Switch | Lets agents |
| --- | --- |
| Context assembly | Get a note and its links in one answer |
| Change notes | Create, edit, and move notes, with a `writer` credential |
| Delete notes | Move notes to the trash, together with "Change notes" |
| Semantic search | Search by meaning and find related notes. Needs the Smart Connections plugin |
| Templates | Create notes from your Templater templates, together with "Change notes" |
| Open notes | See which notes you have open, and open one for you |

Templates can run code. Agents can only use the ones in your templates folder, and cannot change that folder while
the switch is on. Look through it before you switch it on.

**Recent changes** in the settings lists what agents changed, each with an Undo button. The history is kept
outside the vault, so it is not synced.

**Request log**, under Diagnostics, keeps a line for every request beside that history: which agent, which note, and how it
ended. It never holds note text, search words, or tokens, and lines older than 14 days are removed.

## What it does not do

- Run Obsidian commands or Dataview queries.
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
[API contract](docs/api-contract.md).

## Develop

`task contracts:list` shows everything this repository can do. Start with [CONTRIBUTING.md](CONTRIBUTING.md) and
the [documentation index](docs/README.md).
