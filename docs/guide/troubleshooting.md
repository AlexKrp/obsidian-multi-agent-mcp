# Problems and answers

## The agent cannot connect

1. Is Obsidian open, with your vault? The plugin works only while Obsidian runs.
2. Does **Server status** in the plugin's settings say `Listening on ...`? If not, switch on **Enable MCP**.
3. Is the credential still under **Credentials**? It expires after 30 days, unless you chose otherwise. Create a new one and
   use its config.
4. Did you change **Port** or **Address**? The config holds the old one. Create a new config.

## The server does not start

**Server status** says why. Most often another program uses the port, or a second vault with this plugin is open. Choose another
**Port**, such as `27125`, and create a new config. Each vault needs its own port.

## What an agent may report

| It says | It means | What to do |
| --- | --- | --- |
| `FEATURE_DISABLED` | A switch is off | Switch it on under [Features](features.md), if you want that |
| `PERMISSION_DENIED` | Its role or session does not allow this | Give it another [role](agents-and-rights.md), or press **Allow** if it is a lead |
| `AUTH_REQUIRED` | Its session ended, or its credential is gone | Usually it opens a new session by itself. If not, create a new credential |
| `REVISION_CONFLICT` | The note changed since the agent read it | Nothing was lost. The answer tells the agent what to do: send the change again, or read the note first |
| `INTEGRATION_UNAVAILABLE` | Smart Connections, Templater, or Dataview is missing, too old, off, or still loading, or does not know a note | Install it, update it, or switch it on ([which version](features.md)), wait a moment, then restart Obsidian. If the answer says that one note is not in the index, nothing is broken: that note is new, very short, or excluded in Smart Connections. The agent can search with words instead |
| `RATE_LIMITED` | It asked for too much in a short time | It should wait and go on. Smaller questions help |

## The agent does not see the tool

Agents are told about templates and Dataview only while **Templates** or **Dataview queries** is on under
[Features](features.md). If you switched it on while the
agent was connected, connect the agent again. In most apps, starting a new chat or restarting the app does that.

## Search does not find a note

- By words, every word must be in the note. Ask with fewer words.
- By meaning, new and very short notes may be missing until Smart Connections has read them.
- With Dataview, a task or field is missing when the calculation in the query fails for it. Ask again with a simpler question.
  [More about Dataview](dataview.md#if-something-is-missing)
- Only notes are searched, not PDFs or images.

## Searching is slow

- The first search after Obsidian starts reads notes from the disk. Later ones are faster.
- The first search by meaning can wait up to 15 seconds for Smart Connections to load its index. If that is not enough, ask again a little later.
- Obsidian becomes much slower while its window is covered by another app, hidden, or minimized. **Full speed in the background**, under
  **Server** in the plugin's settings, prevents that. It is off at first, because it can use more battery and processor time. If Obsidian was already out of sight when it started, show
  its window once.
- In a vault with clearly more than 2,000 notes, narrow the search to a folder or a tag.
- On battery a Mac can go to sleep after a few minutes, and then agents get no answer at all.

## Obsidian uses more battery or processor time in the background

With **Full speed in the background** on, your other plugins also work at full speed while the window is out of sight, such as Smart Connections
while it reads new notes. Switch it off if that matters more to you than quick answers. It counts for every open vault.

## Undo is refused

The note was changed, moved, or deleted after that change. See [undo](undo-and-history.md#undo-a-change).

## Still stuck?

See the full list of [known issues](../internal/known-issues.md), then
[open an issue](https://github.com/AlexKrp/obsidian-multi-agent-mcp/issues/new/choose). Say which versions of Obsidian and of the
plugin you use. Leave out tokens and private notes.

Report a security problem [privately](../../SECURITY.md) instead.
