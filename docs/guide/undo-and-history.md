# Undo, history, and logs

## Undo a change

Open the plugin's settings and look at **Recent changes**. It lists the last 20 changes: what was done, to which note, by which
agent, and when. Choose an entry that starts with **Undo:** to take that change back.

- **Undo works after a restart**, and also when **Change notes** is off.
- **It is refused if the note changed since.** The newer text would be lost. If an agent changed one note several times, undo the
  newest change first.
- **Older than the last 20?** An agent can undo a change with its change id. Ask agents to report the ids.
- **A note that an agent created** is deleted by the undo. You can always do that here. An agent can do it only while
  **Delete notes** is on, and a helper never can.
- **You can undo an undo.**

Only changes made through this plugin are here. For your own edits, use Obsidian's file recovery.

## What is kept, and where

Both are kept on your computer, outside the vault, so they are not synced and agents cannot read them as notes:

| | Holds | Kept for |
| --- | --- | --- |
| Change history | What changed, and the earlier text of changed notes | Up to 90 days or 500 MB |
| Request log | One line for each request: which agent, which note, how it ended. Never note text, search words, or tokens | 14 days, at most 50 MB |

They are in a folder named `multi-agent-mcp`:

| System | Folder |
| --- | --- |
| macOS | `~/Library/Application Support/multi-agent-mcp` |
| Windows | `%APPDATA%\multi-agent-mcp` |
| Linux | `~/.local/share/multi-agent-mcp` |

Each vault has its own folder in there. You can undo a change only on the computer where it was made, and only while the vault
stays in the same place: if you move or rename the vault's folder, a new history starts.

## Delete them

- **Clear change history**, under **Recent changes**, deletes the history and the earlier text. Your notes stay as they are, but
  you can no longer undo anything.
- **Clear request log**, under **Diagnostics**, deletes the log. Switch off **Request log** to stop it.

Removing the plugin does not delete this folder. Clear both first, or delete the folder yourself. It holds the history of
all your vaults.
