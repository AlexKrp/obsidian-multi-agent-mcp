# Multi-Agent MCP

An Obsidian plugin that lets one AI agent, or a team of them, work with your vault, over MCP or HTTP. Agents can look around, search,
read, and, if you allow it, change notes. Every change is planned first, never overwrites a newer edit it can
see, and can be undone from the settings tab.

It runs inside Obsidian on your computer and listens only there. Nothing works until you switch it on.

**State:** early. Tested with Obsidian 1.13.4 to 1.16.2 on macOS and with Claude Code. Try it on a copy of your vault first.
What each version brings is in the [changelog](CHANGELOG.md).

## Start

You need Obsidian 1.13 or newer on a computer.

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

## User guide

- [Get started](docs/guide/getting-started.md), step by step, up to the first change
- [Agents and their rights](docs/guide/agents-and-rights.md): the roles, what no agent can do, and how to stop one
- [Features](docs/guide/features.md): what each switch does
- [A team of agents](docs/guide/teams.md): one agent that leads helpers with fewer rights
- [Undo, history, and logs](docs/guide/undo-and-history.md)
- [Problems and answers](docs/guide/troubleshooting.md)

## What agents can do

With a `reader` credential: read notes, search them, follow links, and look through folders, tags, and properties.

The rest is off until you switch it on, under **Features** in the settings:

| Switch | Lets agents |
| --- | --- |
| Context assembly | Get a note and its links in one answer |
| Open notes | See which notes you have open, and open one for you |
| Semantic search | Search by meaning and find related notes. Needs the Smart Connections plugin |
| Change notes | Create, edit, and move notes, with a `writer` or `lead` credential |
| Delete notes | Move notes to the trash, together with "Change notes" |
| Templates | Create notes from your Templater templates, together with "Change notes" |

Templates can run code, so [read this first](docs/guide/features.md#templates).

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
