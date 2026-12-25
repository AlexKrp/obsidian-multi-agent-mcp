# Known issues

The one list of open problems. A fixed one leaves the list; git keeps the history.

**Order of work.** An answer that is wrong without saying so is fixed before new features. A
misleading hint or error is fixed in small batches. An inconvenience waits until someone is in that
code.

**Each fix.** Reproduce it in real Obsidian, watch a test fail, fix the cause once in the shared
code, and add a question to `task e2e:check` when the stand-in could not have shown it.

## Misleading

| What happens | State |
| --- | --- |
| A property whose **name** has an accent stored as a separate character is not found by the other spelling. Values and tags are | Open, unlikely |
| `meta.budget.returned_items` is 0 on a note read that returned the note, because it counts list entries | Open |

## Limits

| What happens | State |
| --- | --- |
| A role revoked on one synced device stays valid on another until the plugin reloads there, and that device's next save can bring it back | Open |
| A vault clearly larger than 2,000 notes can have searches cut off while Obsidian is minimized | Phase 6 index |
| Ten agents failed the load test in Phase 2, not repeated since. Five is the supported size | Not planned |
| Agents that add to one shared note at the same time often collide, because each reads, plans, and applies in separate steps. In the Phase 5b team run, 3 of 20 lines were given up after three conflicts and added by the lead. Nothing is lost. Letting one agent write the shared note avoids it | Open |
| Files that are not notes are listed, but cannot be read, created, or changed | Open |
| Daily notes follow Obsidian's own plugin. Settings of the community plugin Periodic Notes are not read | Open |
| Smart Connections 4.7.2 stops working when it is switched off and on again in one session, and semantic search then says it is not ready. Restarting Obsidian helps | Not ours |
| Once, the first search by meaning found nothing and gave no warning, right after a run that had added and removed 1,000 notes. It did not happen again in three runs, two of them after a restart | Open, cause not found |
| After an update, Templater or Smart Connections may work differently inside, and the feature then answers `INTEGRATION_UNAVAILABLE`. `task e2e:check` shows it | By design |
| A plugin that another plugin starts later, without enabling it in Obsidian, counts as missing for semantic search and templates | Open, unlikely |
| Semantic search takes about 0.7 seconds with 580 notes and 21,000 sections, because Smart Connections looks up each section slowly. It works in short slices, so Obsidian stays usable | Open, grows with the vault |
| Finding a template's questions runs its script once with made-up answers. A script that calls the web or writes by its own means, not through `tp`, does that with them | By design |
| `create_from_template` cannot use a template whose script writes files, such as one that takes the next number from a list | By design |
| An agent cannot end its own session. It times out, or the user ends it | Open |
| Moving a note does not rewrite links to it. The plan warns, with the number of notes | By design: undo could not take the rewrites back |
| An edit made outside this API in the instant before a move or a delete can be missed. Obsidian has no single step for either | Open, unlikely |
| Undoing a deleted note brings back its text, but not a byte order mark at its start | Open, harmless |
| After a crash that cut a note short, the change is `unknown` and has no Undo. Its earlier text is still in the `content` folder of the change history, named by the hash in the journal | Open, unlikely |
| A section edit is refused when it is not certain where the section ends, such as with an underlined heading. `replace_text` works | By design |
| The settings tab shows the last 20 changes. Older ones are undone over the API | Open |
| Versions older than 1.15.1 have no load test | [Open decision 9](open-decisions.md), Phase 7 |

## Obsidian versions

Nothing found from 1.13.0, our oldest supported version, to 1.16.2 breaks this plugin. Details and
gaps: [Obsidian changelog research](research/2026-12-24-2148-obsidian-changelog-1.11-to-1.16.md).
