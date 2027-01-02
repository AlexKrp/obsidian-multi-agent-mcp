# Get started

You need Obsidian 1.15.1 or newer on a computer, and an AI agent that can use MCP servers over HTTP. The plugin is tested with
Claude Code on macOS.

Try it on a copy of your vault first.

## 1. Install the plugin

Open the [plugin's page in the Obsidian directory](https://community.obsidian.md/plugins/multi-agent-mcp) and press
**Add to Obsidian**. Then press **Install** and **Enable** in Obsidian.

<details>
<summary>Install it by hand instead</summary>

1. Download `main.js`, `manifest.json`, and `styles.css` from the
   [latest release](https://github.com/AlexKrp/obsidian-multi-agent-mcp/releases/latest).
2. Put them in `.obsidian/plugins/multi-agent-mcp/` in your vault. Create the folder if it is not there.
3. Restart Obsidian and switch on **Multi-Agent MCP** under Settings, **Community plugins**.

</details>

## 2. Connect Claude Code

Open Settings, **Multi-Agent MCP**.

1. Under **Server**, switch on **Enable MCP**. **Server status** should now say `Listening on http://127.0.0.1:27124`.
2. Under **New credential**, enter a **Label**, such as `claude code`, and leave **Role** on `reader`. A reader cannot change
   anything.
3. Press **Copy MCP client config**.
4. Save the copied text as a file outside your vault and outside any project, for example `obsidian-mcp.json` in your home
   folder. It holds a secret token, so do not share or commit it.
5. Start Claude Code with that file:

```sh
claude --mcp-config ~/obsidian-mcp.json
```

Keep Obsidian open. The agent can reach your notes only while it runs.

Obsidian becomes much slower while its window is covered, hidden, or minimized. If agents should work fast while you use another app, switch on
**Full speed in the background**, also under **Server**. It can use more battery.

## 3. Ask something

- "What did I write about the relaunch?"
- "Which notes link to my project plan?"
- "List the notes tagged `idea` that have no status."
- "What is in today's daily note?"

For questions about tasks, dates, and totals, [add Dataview](dataview.md).

In the plugin's settings, the agent now appears under **Live sessions**, with the number of notes it read.

## 4. Let it change notes

A reader stays a reader. To let an agent write:

1. Under **Features**, switch on **Change notes**.
2. Create a new credential with the role `writer`, and connect the agent with its config.
3. Ask for a small change first, such as "Add a line to today's daily note".
4. Look at **Recent changes** in the settings, and try the undo there.

## Other agents

Any client that can connect to an MCP server over HTTP and send an `Authorization` header should work, but only Claude Code
is tested. The copied config holds the address and the header it needs. Some clients want them in another format.

Next: [agents and their rights](agents-and-rights.md)
