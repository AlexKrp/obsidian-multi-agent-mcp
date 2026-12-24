# Phase 4 plan — Safe writes

Goal: agents edit notes without losing work, and you can undo. The phase is defined in
[roadmap.md](../roadmap.md), and the design in [write-model.md](../write-model.md).

**Status: complete, 2026-12-24.** The exit check passed; see [Results](#results). What the code does
now is in [write-model.md](../write-model.md).

## Decisions

| # | Question | Decision | Why |
| --- | --- | --- | --- |
| 1 | Where is the journal? | A folder for each vault in the user's application data folder, named by a hash of the vault's path. On a Mac: `~/Library/Application Support/agentic-obsidian-api/<hash>/` | Outside the vault, so no sync copies old note text. It needs no private Obsidian API. The cost: moving or renaming the vault folder starts a new history |
| 2 | What format? | Text files with one JSON entry per line, only ever added to | Readable without our plugin, and a crash can damage only the last line. SQLite is not needed for a few thousand entries, and would tie us to the Node version inside Obsidian |
| 3 | Where is the old note text? | Beside the journal, one file for each version, named by its content hash | Undo needs the text, not only the hash. The same version is stored once |
| 4 | How long is it kept? | 90 days or 500 MB, whichever comes first. Oldest whole files go first | Undo is for recent mistakes. **Deleted note text stays on this computer until then**, so settings also get "Clear change history" |
| 5 | What goes to disk? | Writes and undos only. Session starts, context reads, and refusals stay in memory, as now | Reads can then never push out writes, and nothing slow is added to reading |
| 6 | One switch or two? | One, "Change notes" (`changes`). Remove `note-write` | Every write goes through plan and apply, so the second switch would never mean anything. The API is unreleased, so removing it is still cheap |
| 7 | Does a person approve each change? | No. The `writer` role and the switch are the permission; the journal and undo are the safety net | Asking for each edit would stop a team of agents. It can be added later without changing the API |

## The journal

```text
<application data>/agentic-obsidian-api/<hash of the vault path>/
  vault.json                 the vault path and the format version
  journal-000001.jsonl       entries, one per line; a new file every 5 MB
  content/<sha256>           the text of a note before a change
```

Folders are readable only by the user (`0700`, files `0600`; on Windows, the user profile's own rules).

An applied change is two lines. The first is written, and forced to disk, **before** the note is
touched:

```json
{"v":1,"seq":4182,"at":1798140000000,"kind":"intent","change":"chg_7f3a","operation":"append_to_section","path":"Projects/Plan.md","before":"sha256:ab…","after":"sha256:cd…","actor":{"actor_id":"sess_…","parent_id":"cred_…","client_id":null},"key":"018f…","request_id":"req_…","undoes":null}
{"v":1,"seq":4183,"at":1798140000012,"kind":"result","change":"chg_7f3a","outcome":"applied"}
```

`outcome` is `applied`, `conflict`, or `failed`.

**After a crash.** An intent with no result is settled at the next start by reading the note: its hash
equals `after`, so it was applied; or `before`, so it was not; or neither, and it is reported as
`unknown`. A broken last line is dropped. A broken line anywhere else turns writing off, with the
reason in settings and in capabilities, rather than guessing.

**`seq` never goes back.** Entries in memory share the sequence, so the journal reserves numbers in
blocks and continues after the last block. A gap is normal; a repeat is a bug.

**No journal, no write.** If the intent cannot be stored, for example on a full disk, the change is
refused and the note is not touched.

## Tasks

| Task | What | Check | State |
| --- | --- | --- | --- |
| P4-0 | Approve the decisions above | This page | done |
| P4-1 | Probe in real Obsidian: write and force a file to disk from the plugin, time it, and kill Obsidian between intent and result. Repeat the `vault.process` probes, last run on 1.13.7, on 1.15.1 and 1.16.2 | Recorded here | done |
| P4-2 | The journal on disk: append, reload, settle open intents, retention, clear | Unit tests, with a crash after every step | done |
| P4-3 | Schemas for `plan_changes`, `apply_changes`, and `undo_changes`, before their code | `task contract:check` | done |
| P4-4 | `append_to_section` from plan to undo, with expected revision and idempotency key | Contract tests: a stale revision, a repeated key, a lost reply | done |
| P4-5 | Settings: the switch, recent changes with Undo, "Clear change history"; write counts on live sessions | Settings tests, and a look in real Obsidian | done |
| P4-6 | The other operations, one at a time. `create_file` with its own guard, because two creates at once both succeed in Obsidian. Delete last, behind its own switch | The same tests for each one | done |
| P4-7 | Load test: five agents writing, with deliberate conflicts on one note, over REST | `task e2e:load`, no lost update | done |
| P4-8 | Undo after Obsidian restarts; record results; close the phase | Exit check | done |

P4-1 comes first on purpose: if it fails, the design changes and no code is lost. P4-4 proves
everything hard on the smallest operation. MCP write tools are Phase 5b.

**Exit check:** no update is lost in the load test, a retry never applies twice, and undo works after
Obsidian restarts.

## Rules every write follows

- The expected revision is checked inside `vault.process`, in the same step as the change. Nothing in
  that callback waits.
- One change at a time for each note inside the plugin. The revision check still catches sync and
  other plugins.
- The same idempotency key returns the first answer, after a restart too. Keys belong to the role
  credential, not to the session.
- An undo is a new change. It checks that the note is still as the change left it, and is refused with
  `REVISION_CONFLICT` if someone edited it since.
- A plan lives in memory for 10 minutes and dies with a restart: `PLAN_EXPIRED`, plan again.
- A note a person is typing in at the same moment is not protected beyond the revision check.

## Decided while building

| Question | Decision | Why |
| --- | --- | --- |
| Who may delete? | The `writer` role gained `vault:delete`. It works only while "Delete notes" is on, which is off by default. A writer credential made before this cannot delete | The plan named a switch but no role, and without one no agent could use it |
| How much in one plan? | One operation on one note | Obsidian changes one note at a time, so a larger plan could be half applied |
| `update_file`, `rename_file` | Not built | `replace_file` and `move_file` already do it |
| Links to a moved note | Not rewritten. The plan warns, with their number | The rewrites would be changes to other notes that undo could not take back |
| When a history file is closed | 5 MB, 50 MB of old text, or 7 days | Only whole files are removed, so a file that stays open would outlive the 90 days |
| Request size | `max_change_body_bytes`, 256 KiB, only for `/v1/changes` | Bodies now carry note text, and the 16 KiB limit was too small |

The line format gained `to`, for moves, and `tier` and `session_id` in `actor`.

## Results

**P4-1, the probe**, on 1.15.1 and 1.16.2:

| Measured | 1.15.1 | 1.16.2 |
| --- | --- | --- |
| Add one line and force it to disk, p50 / p95 | 19 / 21 ms | 20 / 31 ms |
| Write a 20 KB text and force it to disk, p50 / p95 | 21 / 22 ms | 22 / 30 ms |

- A callback that throws leaves content and `mtime` untouched, and 20 `process` calls at once run one
  after the other.
- `vault.read` hides a byte order mark. On 1.16.2, the one version asked, the `process` callback sees
  it. The writer sets it aside and puts it back; otherwise such a note would always conflict.
- `vault.rename` never rewrites links in other notes.

**P4-7, five agents changing one note at the same moment.** "Answers lost" are applies whose answer was
thrown away and asked for again with the same key:

| Obsidian, window | Applied | Conflicts | Answers lost | Apply p50 / p95 | Updates lost |
| --- | --- | --- | --- | --- | --- |
| 1.15.1, visible | 806 | 850 | 394 | 68 / 147 ms | 0 |
| 1.16.2, visible | 444 | 469 | 212 | 69 / 114 ms | 0 |
| 1.16.2, hidden | 121 | 134 | 61 | 195 / 253 ms | 0 |

No freeze over 100 ms. Every line reported as applied is in its note once, and no other line is.

**P4-8, restarts**, on 1.15.1:

- A change made before a normal restart was in the audit after it, and undo put the note back.
- Obsidian was killed during the write load, with one change open. The next start settled it as not
  applied, and every note matched the history.

**In settings**, on 1.16.2: a press on Undo put a note back, and the second press on "Clear change
history" removed everything from the folder.

**Independent review for data loss.** It found eight problems. Seven are fixed, each with a test:

- A section edit could delete the sections after it, when a heading was hidden from our simple reader:
  code opened on a list line, or an underlined heading. Such code is now read correctly, and an edit
  is refused when the end of a section is not certain. On 1.16.2, 877 sections of odd notes were
  compared with Obsidian's own parser: 487 ended in the same place, 390 were refused, none differed.
  That comparison also found headings inside HTML. A short version of it is in `task e2e:check`.
- A plugin reload during a write could record that change as not applied. The new load now waits for it.
- An agent could delete a note by undoing an undo, with "Delete notes" off.
- Smaller: comments after a changed property, front matter with old Mac line endings, and the last
  result in a closed history file.

The eighth, a note cut short by a crash, is in [known issues](../known-issues.md).

**Not checked:** Windows and Linux, a full disk in real Obsidian (only in a unit test), and Obsidian
older than 1.15.1.
