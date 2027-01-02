# Changelog

Versions follow [Semantic Versioning](https://semver.org). The API has its own version, `v1`: from 0.1.0 on, nothing in it
is removed or renamed without a `v2`. One exception: Dataview queries, dropped in 0.7.0.

## 0.7.0

Released on 2027-01-02.

- **Dataview queries are gone**, with their switch, the tool `query_dataview`, and the route `POST /v1/search/dataview`. Dataview has had no release since
  April 2025, and one slow query could freeze Obsidian until a restart. Agents can still find tasks by reading and searching notes. The Dataview plugin
  itself and your notes are not touched. **For programs that call the route:** it is removed from `v1`, and answers 404.

## 0.6.0

Released on 2027-01-02. No route, tool, field, or error code of `v1` was added, removed, or renamed.

- **Obsidian 1.15.1 or newer is needed.** Before that, Obsidian works only once a second while its window is covered or hidden, and a Dataview query could
  miss what an agent had written just before. In an older Obsidian, 0.5.3 goes on working, but gets no updates.
- **Search by meaning works with Smart Connections 4.7.3 and newer.** These load their index only when somebody asks for it, so agents were told that it
  was still loading until you opened the Connections view. Now the first search has it loaded, which can take some seconds.
- **The plugins that some features use have an oldest version:** Smart Connections 4.7.2, Templater 2.25.0, and Dataview 0.5.68. An older one counts as
  missing. The settings then show a row that opens the page to install it, and agents get the same link to pass on to you.

## 0.5.3

Released on 2027-01-02. No route, tool, field, or error code of `v1` was added, removed, or renamed.

- **The links of a note are complete.** `read_note_links` left out links written in properties, without saying so, although links to a note, and the counts,
  had them. Now it lists them too, and broken ones are in `unresolved`. Lists get longer, so a note with many links can need one more page.
- **Working links are no longer called broken:** `[text](My%20Note.md)`, `[text](<My Note.md#Part>)`, a link with a `|` inside a table, and one with a
  no-break space in the name. An agent could have "repaired" a good link.
- **A session that has ended** is named as such by `read_capabilities` over MCP, with how to open a new one. It described the rights of the role
  instead. Nothing could be changed that way: every other tool refused the session.

## 0.5.2

Released on 2027-01-02. No route, tool, or error code of `v1` was removed or renamed.

- **Properties with an accent in their name:** an accent can be stored in two ways that look the same. Agents found only the notes that store it the
  way they asked, without a warning, and changing such a property could add a second one beside it. Now both ways mean the same property.
- **Related notes:** for a note that Smart Connections does not know, agents were told to try again later, though it may never appear there. Now they are
  told to search with their own words. **For programs that read the answer themselves:** it is no longer `retryable`, and its action is `search_with_query`.
- **Agents that may only read** are no longer told how to create a daily note, which they cannot.

## 0.5.1

Released on 2027-01-02. No route, tool, action, or error code of `v1` was removed or renamed.

- **After a write conflict, agents get one next step that works.** The refusal told them to call `read_note` with fields that it refuses. Now it says
  either to send the same change again with `expected_revision` `"any"` (new action `send_again_with`), or to read the note.
  **For programs that read `recovery` themselves:** `current_revision` is no longer in it. `read_note` returns the revision together with the text.
- **Every other refusal leads somewhere too.**
  - An agent that may only read, or only change one folder, could be sent in a circle: it opened a new session with its old one, or with the same
    folder, and was refused again. Now it is told to leave the old session out.
  - When a feature, the server, or a right is missing, the answer says that only you can change that, and where.
  - After a plan that was already applied and undone, the agent reads the note first.
  - **For programs that read `recovery` themselves:** `tool` is only there when that tool takes `parameters` as they are. So it is gone when the
    caller has to correct its own request, and after `FEATURE_DISABLED` and `TRANSPORT_DISABLED`. `INVALID_PATH` names the field and no example
    path.
- **One refusal names every mistake in a call**, such as a bad path together with a limit that is too high. Several at once are
  `INVALID_ARGUMENT`. A single one is answered as before.
- Moving or creating a note onto a name that is taken now says so, and not that the note has another revision.

## 0.5.0

Released on 2027-01-01. Nothing in `v1` was removed or renamed.

- **Full speed in the background**, a new switch under **Server** in the settings. Obsidian becomes much slower while its window is covered,
  hidden, or minimized: reading a note took 30 to 80 ms instead of 7, and a search up to 0.9 seconds instead of 0.06. With the switch on,
  agents no longer wait. Tested in Obsidian 1.16.2 on a Mac.
  **It is off by default, because it can use more battery and processor time:** your other plugins then also work at full speed in the background.

## 0.4.1

Released on 2027-01-01. Nothing in `v1` was removed or renamed.

- **Maintenance only:** newer versions of the bundled web server library (Hono 5.0.8) and of the package that checks requests. Nothing changes
  in how you or your agents use the plugin. Tested with five agents at once in Obsidian 1.16.2.

## 0.4.0

Released on 2026-12-28. Nothing in `v1` was removed or renamed.

- **Dataview queries:** with the new switch on, agents can ask your Dataview plugin for tasks and for tables of fields, with sorting and
  totals. A query changes nothing, but a slow one can freeze Obsidian until you restart it. Several agents take turns. Tested with
  Dataview 0.5.68.
  [How to use it](https://github.com/AlexKrp/obsidian-multi-agent-mcp/blob/0.6.0/docs/guide/dataview.md)
- The warning about a call that is repeated now also comes when each refusal names another waiting time.
- **With Templates off, agents are not told about templates**, which saves some of their context. After you switch it on or off,
  an agent that is connected sees the change when it connects again.
- **Recent changes** in the settings now says "created" for a note that an agent made from a template. It said "edited".
- **README:** a new start page, with an example of an agent that fills in a template.

## 0.3.2

Released on 2026-12-28. Nothing in `v1` was removed or renamed.

- **Properties are read and written with Obsidian's own YAML functions**, so an agent gets the value that Obsidian shows. Text such as
  `85310e5` is still not read as a number. What differs from before is rare: `0b11` is text, a value with an unknown tag such as
  `!custom x` is read instead of refused, and a `<<` merge is shown as written.
- A property that an agent writes gets double quotes where it needs them, as in Obsidian.
- **User guide:** six short pages, from the first connection to undo and problems, linked in the README.
- The plugin files are signed on GitHub as built from this repository. Check one with
  `gh attestation verify main.js -R AlexKrp/obsidian-multi-agent-mcp`.
- Fixed what the review of the Obsidian directory found in the code. The plugin works as before.

## 0.3.1

Released on 2026-12-27. Nothing in `v1` changed.

- The web server library inside the plugin is now Hono 5, and the other libraries have their newest small updates. The plugin works as
  before: checked in Obsidian 1.13.4 and 1.16.2.

## 0.3.0

Released on 2026-12-26. It also holds everything under 0.2.1. Nothing in `v1` was removed or renamed.

- **Find a note by its file name:** `search_metadata` takes `name`, part of the file name. Letter case and accents do not count,
  no file is read, and it works together with folder, tags, and property.
- A note that is not there: the refusal now points to that search with the file name filled in, instead of to a text search.

## 0.2.1

Not released on its own, part of 0.3.0. From the second use by a team of eight agents. Nothing in `v1` was removed or renamed.

- **`insert_before` keeps the blank line** above a heading: a note that had one there has one after the new text too.
- **Limits:** the tools say that one call can ask for at most 50,000 bytes, not only that this is the default.
- After a change with `"any"`, the answer says that there is no need to read the note back.

## 0.2.0

Released on 2026-12-26. From the first use by a team of eight agents. Nothing in `v1` was removed or renamed.

- **Correct text in a busy note:** `replace_text` takes `"any"` instead of a revision when the text is in the note exactly once, so
  an agent can correct its own line while others keep writing. A conflict says so when this is the way out.
- **Long notes:** the first read holds the first part of the text and says where to go on, instead of holding no text.
  A program that writes a whole note back has to check `meta.truncated` first.
- **Search:** words in double quotes must stand together. A snippet shows the longest word or phrase found, and the text of the
  note before its properties.
- **Hashes:** a property such as `85310e5` is read as text, not as the number 8531000000.
- **Sessions:** `open_session` says which session opened yours, and agents are told that a session ends after an hour unused.
- `search_metadata` no longer sends `pre_filter_stale`, which was always true there. The field stays in the contract.

## 0.1.0

Released on 2026-12-26. First release. It runs in Obsidian 1.13 or newer on a desktop, and was tested on macOS with Claude Code.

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
