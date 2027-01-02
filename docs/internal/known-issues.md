# Known issues

The one list of open problems. A fixed one leaves the list; git keeps the history.

**Order of work.** An answer that is wrong without saying so is fixed before new features. A
misleading hint or error is fixed in small batches. An inconvenience waits until someone is in that
code.

**Each fix.** Reproduce it in real Obsidian, watch a test fail, fix the cause once in the shared
code, and add a question to `task e2e:check` when the stand-in could not have shown it.

## Misleading

None known.

## Limits

| What happens | State |
| --- | --- |
| A role revoked on one synced device stays valid on another until the plugin reloads there, and that device's next save can bring it back | Open |
| A vault clearly larger than 2,000 notes can have searches cut off while Obsidian is minimized and "Full speed in the background" is off | Phase 6 index |
| Ten agents failed the load test in Phase 2, not repeated since. Five is the supported size | Not planned |
| Files that are not notes are listed, but cannot be read, created, or changed | Open |
| Daily notes follow Obsidian's own plugin. Settings of the community plugin Periodic Notes are not read | Open |
| Smart Connections 4.7.2 stops working when it is switched off and on again in one session, and semantic search then says it is not ready. Restarting Obsidian helps. 4.7.4 went on working in the one try made | Not ours |
| Once, the first search by meaning found nothing and gave no warning, right after a run that had added and removed 1,000 notes. It did not happen again in three runs, two of them after a restart | Open, cause not found |
| After an update, Templater, Smart Connections, or Dataview may work differently inside, and the feature then answers `INTEGRATION_UNAVAILABLE`. `task e2e:check` shows it | By design |
| A plugin that another plugin starts later, without enabling it in Obsidian, counts as missing for semantic search, templates, and Dataview queries | Open, unlikely |
| Semantic search takes about 0.7 seconds with 580 notes and 21,000 sections, because Smart Connections looks up each section slowly. It works in short slices, so Obsidian stays usable | Open, grows with the vault |
| Finding a template's questions runs its script once with made-up answers. A script that calls the web or writes by its own means, not through `tp`, does that with them | By design |
| A Dataview query over many tasks holds Obsidian still while it runs: about 0.3 to 0.7 seconds for 10,000 tasks. Several queries take turns. A pattern written to be slow can freeze it | Accepted, see [security.md](security.md#dataview-queries) |
| Dataview gets several times slower when it is switched off and on again in one session. Restarting Obsidian helps | Not ours |
| `task e2e:check` stopped once in four runs because Obsidian's command line did not answer while the script created a template. Again on 2027-01-01, in one run of three | Open, cause unknown |
| Dataview leaves out a row whose calculation fails, and neither it nor the answer says so. The tool text does | Not ours |
| `create_from_template` cannot use a template whose script writes files, such as one that takes the next number from a list | By design |
| `meta.budget.returned_items` is 0 on a note read that returned the note, because it counts list entries | By design: the contract says so |
| An agent cannot end its own session. It times out, or the user ends it | Open |
| `read_note_links` reads some rare forms differently from Obsidian. A link in an HTML comment or a formula, and `[t](My Note.md)` with a bare space, is listed although it is none. A link whose text holds brackets or a picture is missed. A property that holds two links as one text is none, where Obsidian counts one broken link | Not planned: needs a full Markdown parser |
| Moving a note does not rewrite links to it. The plan warns, with the number of notes | By design: undo could not take the rewrites back |
| An edit made outside this API in the instant before a move or a delete can be missed. Obsidian has no single step for either | Open, unlikely |
| Undoing a deleted note brings back its text, but not a byte order mark at its start | Open, harmless |
| After a crash that cut a note short, the change is `unknown` and has no Undo. Its earlier text is still in the `content` folder of the change history, named by the hash in the journal | Open, unlikely |
| A hash written without quotes, such as `85310e5`, is read as text, but Obsidian's index holds the number, so `search_metadata` does not find it as text | Not ours |
| Tags such as `#tv`, `#3-`, or a colour code are listed when they are in the text, because Obsidian reads them as tags | Not ours |
| `read_note` gives tags without `#`, and `search_metadata` with it. Every filter takes both | `v2`, because it changes published values |
| An undo in a note that others keep changing is refused. Correct the text back with `replace_text` and `"any"` | By design |
| With "Full speed in the background" off, everything is slow while Obsidian is covered, hidden, or minimized. [Measured](research/2027-01-01-2011-obsidian-in-the-background.md) | By design |
| "Full speed in the background" starts to count the next time the window goes out of sight. An Obsidian that starts out of sight stays slow until it is shown once | Open, unlikely |
| With two vaults open, switching "Full speed in the background" or the server off in one also ends it for the other, until the server there restarts | Open, unlikely |
| The test Obsidian lost its window twice when the plugin was reloaded after a load test with the window minimized, with the old code and with the new. It did not happen in eleven more reloads | Open, cause unknown |
| `task e2e:load` right after `task e2e:check` in the same test Obsidian shows one freeze of 1.0 to 1.4 seconds, in five runs of five. In a fresh one there is none, in ten of ten. The code before Hono 5 does the same. In daily use it was not seen | Open, cause unknown |
| The first search after Obsidian starts is slow, because the notes come from the disk | Phase 6 |
| A section edit is refused when it is not certain where the section ends, such as with an underlined heading. `replace_text` works | By design |
| The settings tab shows the last 20 changes. Older ones are undone over the API | Open |

## Obsidian versions

The oldest supported version is 1.15.1. Before it, timers run once a second while the window is out of sight, and a Dataview query, which waits at
most 0.22 seconds, can miss a change made just before. The answer then says so in `meta.index.behind` and a warning. Measured on 2027-01-02: it
happens in 1.13.4, 1.13.7, 1.14.5, and 1.15.0, not in 1.15.1 and 1.16.2. "Full speed in the background" does not help.

Nothing found from 1.15.1 to 1.16.2 breaks this plugin. Details and gaps: [Obsidian changelog research](research/2026-12-24-2148-obsidian-changelog-1.11-to-1.16.md).
