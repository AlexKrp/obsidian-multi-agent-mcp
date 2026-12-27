# Multi-Agent MCP

An Obsidian plugin that lets one AI agent, or a team of them, work with your vault, over MCP or HTTP. Agents can look around, search,
read, and, if you allow it, change notes. Every change is planned first, never overwrites a newer edit it can
see, and can be undone from the settings tab.

It runs inside Obsidian on your computer and listens only there. Nothing works until you switch it on.

**State:** early. Tested with Obsidian 1.13.4 to 1.16.2 on macOS and with Claude Code. Try it on a copy of your vault first.
What each version brings is in the [changelog](CHANGELOG.md).

## Install

You need Obsidian 1.13 or newer on a desktop.

Download `main.js`, `manifest.json`, and `styles.css` from the
[latest release](https://github.com/AlexKrp/obsidian-multi-agent-mcp/releases/latest) and put them in
`.obsidian/plugins/multi-agent-mcp/` in your vault. Restart Obsidian and switch on **Multi-Agent MCP** under Settings,
Community plugins.

## Connect Claude Code

1. In the plugin's settings, switch on **Enable MCP**.
2. Under **New credential**, enter a label and choose a role: `reader`, `writer` to change notes, or `lead` for an agent
   that starts helpers.
3. Press **Copy MCP client config** and save the text as a file outside any project. It holds a secret token.
4. Start Claude Code with it:

```sh
claude --mcp-config /path/to/that-file.json
```

Then ask something like "What did I write about the relaunch?"

## Let one agent lead others

All helpers of one Claude Code session share its connection. With a `lead` credential they can still have different
rights: everyone only reads, until the leading agent asks to change notes and you press **Allow** in Obsidian. It can then
give each helper the right to read, or to change notes in one folder. Switch on **Change notes** and try:

> Open a session named "lead" with the right to change notes, then wait until I have allowed it. Then start two
> helpers and open a session for each one: one that only reads, and one that may change notes in "Projects/Relaunch".
> Put its session id in each helper's task, and never give them yours.

This protects you from a helper's mistakes. It does not stop a hostile one, because they all share one credential.

## Switches

All are off until you switch them on, under **Features** in the settings.

| Switch | Lets agents |
| --- | --- |
| Context assembly | Get a note and its links in one answer |
| Change notes | Create, edit, and move notes, with a `writer` or `lead` credential |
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

## Network and files outside the vault

- **Network:** the plugin contacts no remote service. It has no telemetry, ads, or updates of its own, and needs no account.
  It only answers programs on your computer, at `127.0.0.1`. An AI agent you connect may send what it reads to its own provider, and
  Smart Connections sends text to an online service if you chose an online model there.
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
[API contract](docs/api-contract.md).

## Help and problems

Look at the [known issues](docs/known-issues.md) first, then
[open an issue](https://github.com/AlexKrp/obsidian-multi-agent-mcp/issues/new/choose). Report a vulnerability privately, as
[SECURITY.md](SECURITY.md) says. Pull requests are welcome.

## Develop

You need [Node.js](https://nodejs.org), [Task](https://taskfile.dev), and, to commit,
[Betterleaks](https://github.com/betterleaks/betterleaks) 2. `task deps:node` and `task build` make the same
three files. `task contracts:list` shows everything this repository can do. Start with [CONTRIBUTING.md](CONTRIBUTING.md) and
the [documentation index](docs/README.md).

## License

[MIT](LICENSE). Not affiliated with Obsidian.
