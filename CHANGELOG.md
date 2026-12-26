# Changelog

Versions follow [Semantic Versioning](https://semver.org). The API has its own version, `v1`: from 0.1.0 on, nothing in it
is removed or renamed without a `v2`.

## 0.1.0

First release. It runs in Obsidian 1.13 or newer on a desktop, and was tested on macOS with Claude Code.

- **MCP and HTTP:** agents reach the vault through either one, only from this computer, and only after you switch it on.
- **Reading:** browse folders, tags, and properties; read notes or parts of them; search by text, by properties, and by
  meaning (with Smart Connections). Answers have a size limit and say what they left out.
- **Changing notes:** create, edit, and move them, and delete them with a switch of its own. A change never overwrites
  a newer edit it can see. Several edits to one note go in one call, all or none.
- **Undo:** every change is listed in the settings and can be undone there.
- **Teams of agents:** each agent gets its own session. A lead asks you once for the right to change notes, and gives
  each helper the same rights or fewer. Tested with five agents writing at once.
- **Templates:** create notes from Templater templates, with all questions asked in one step.
- **Request log:** what each agent asked for, without note text or tokens.
