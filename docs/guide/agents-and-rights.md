# Agents and their rights

An agent gets in only with a credential that you create. Without one, nothing can read your vault through this plugin.

## Choose a role

| Role | Can | Use it for |
| --- | --- | --- |
| `reader` | Read and search notes | Questions, research, summaries |
| `writer` | Also create, edit, and move notes, and delete them if you allow it | An agent that you trust with edits |
| `lead` | The same as a writer, but only after you press **Allow** in Obsidian, each session | An agent that starts helpers, or one that you want to approve each time |

Start with `reader`. You can always create a second credential.

Two things must be true before an agent changes a note: its credential allows it, **and** the matching switch under
**Features** is on. If you switch **Change notes** off, no agent can write, whatever its role.

## What no agent can do

- Read or change `.obsidian` or other hidden folders, so also not your plugins and settings
- Create credentials, change roles, or flip switches
- Run Obsidian commands
- Read or change files that are not notes. They are only listed
- Overwrite a newer version of a note that it has not seen. The change is refused, and the agent has to read again

## Limits of this protection

- **A credential covers the whole vault.** You cannot hide a folder from an agent. A lead can limit where its helpers
  *change* notes, but not what they read. Keep notes that no agent should see in another vault.
- **The agent may send what it reads to its AI provider.** That is up to the agent, not to this plugin.
- **Notes can hold instructions.** Text that you copied from the web may try to steer an agent. Give a `reader` credential to an
  agent that works with such notes.

## Keep tokens safe

- The token is shown once, and the plugin saves only a hash of it. If you lose it, create a new credential.
- A credential stops working after 30 days, unless you switched on **Never expires**.
- Anyone who has the token and runs a program on your computer can use it. Keep the config file out of your vault, of shared
  folders, and of Git.

## Stop an agent

In the plugin's settings:

- **Live sessions:** remove a session to end it. The agent can open a new one.
- **Credentials:** remove a credential to lock the agent out for good. Its sessions end too.
- **Enable MCP** and **Enable the REST API:** switch both off to stop everything.

If you sync `.obsidian` between devices, a credential that you removed on one can stay valid on another until the plugin
reloads there. Remove it there too.
