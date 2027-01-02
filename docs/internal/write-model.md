# Write model

Writes use a plan/apply workflow rather than ambiguous direct patches. The model
is built for **a team of agents writing concurrently**, so concurrency is a design
constraint here, not an optimisation. See [concurrency.md](concurrency.md).

## Workflow

### 1. Read

The agent reads a note and receives its `revision` — a hash of the file's
content.

Revisions come from **file content, never from the metadata cache**, which is
eventually consistent. An agent must see its own writes; a read-your-writes
failure is a correctness bug, not a caching nuance.

### 2. Plan

`POST /v1/changes/plan` takes one operation on one note, with the `expected_revision` the agent
read, or null when the note must not exist yet. It changes nothing, so it needs only read scope. The
answer names the change (`change_id`), shows a diff, counts added and removed lines, gives the
revision the note would have, and lists the scopes applying it needs. A plan that would change
nothing is refused.

An agent never gets back text it already has: `diff` is null for `create_file` and `delete_file`. For the
rest it is at most 4,000 bytes, unless `max_response_bytes` asks for more. A longer one is left out and named in
`meta.omitted`, and a warning says that the plan is good all the same.

A plan lives in memory for ten minutes, and a session keeps at most 20. A restart ends them all:
`PLAN_EXPIRED`, plan again. It belongs to the role credential, so another session of that role can
apply it.

### 3. Inspect

The agent, or its lead, reads the diff. Edits far apart get a hunk each. No person has to approve a change: the `writer` role and the
"Change notes" switch are the permission, and the history with undo is the safety net.

### 4. Apply

`POST /v1/changes/apply` takes the `change_id` and an `idempotency_key`. The revision is checked
again inside the write itself. The answer is the change as recorded, with its new revision, which is
the `expected_revision` for the next one.

### 5. Undo

`POST /v1/changes/undo` takes the `change_id` and a key of its own. It puts back the stored text, also
after a restart. An undo is a new change: it is refused with `REVISION_CONFLICT` if the note was
changed since, and it can be undone. It needs `vault:update`. An undo that removes a note, such as
undoing `create_file`, needs what deleting needs: the "Delete notes" switch and `vault:delete`. The
user can undo anything from the settings tab, whatever the switches say.

### One step instead of two

`POST /v1/changes` (`change_note`) plans and applies in one call: the same revision check, history, and undo, and no
diff. It takes every operation except `replace_file` and `delete_file`, which are worth a look first. It has no
`idempotency_key`, because the request is its own: when the note has moved on and this session already made exactly
this change from that revision, it gets the first answer. Another session gets `REVISION_CONFLICT`.

### Several edits in one call

`edit_note` takes up to 20 of the operations that change text or properties. They are made in order, each on the result
of the one before, and **all or none**. It is one change with one undo. A refusal names the edit that did not fit, such as
`operation.edits[1].heading`.

### Adding or correcting text without reading first

Two operations of `change_note` take `"any"` as `expected_revision`: `append_to_section`, and `replace_text` with `expected_count` 1.
The plugin reads the note, changes it, and writes, in one turn of the queue that all changes go through, so agents that work in one
note never collide. Neither can remove text its agent does not know: the first only adds, and the second names the exact text it
replaces, which must be in the note exactly once. Longer `find` text makes it unique. Everything else places or removes text by
position, so it needs a revision, and so does every plan. What keeps it safe:

- **The exact revision is still checked inside the write.** If the user or a sync changed the note in that instant, the plugin starts
  again, at most three times, and then answers `REVISION_CONFLICT`.
- **The same request from the same session is made once.** To add the same text twice, pass a revision. After an undo it works again.
- **A repeated correction whose text is there again is refused.** The text may be somebody else's, and nobody can tell a retry from a
  second correction. A longer `find`, or a revision, says which text is meant. When the old text was still in the note after the
  correction, such as "a" to "a b", the repeat gets the first answer.
- **Overlapping text counts.** `| a |` is in `| a | a |` twice.
- **`new_revision` is null in the answer, and a warning says why,** and that nothing has to be read back. The agent has not seen the rest
  of the note, so it has to read before any change that does not take `"any"`.
- **Nothing is tried again when it is not known whether the text was written.**

**After a `REVISION_CONFLICT`, `recovery` names one next step that works as it is.** For one of these two operations it is `send_again_with`: the same
`change_note` again, with `expected_revision` `"any"`. For everything else, and when it is not known what was written, it is `read_latest`:
`read_note` with the `path`. The current revision is not in the answer, because with it an agent could write over text that it has not seen.

## Structured operations

One operation in each plan:

| Operation | What it does | Scope to apply |
| --- | --- | --- |
| `create_file` | Makes a note, and its folders. Never overwrites | `vault:create` |
| `create_from_template` | Makes a note from one of the user's Templater templates | `vault:create`, also to plan |
| `replace_file` | Replaces the whole note | `vault:update` |
| `append_to_section` | Adds lines to a heading's own text, above its first subheading; without a heading, at the end of the note | `vault:update` |
| `replace_section` | Replaces everything under a heading, subheadings included | `vault:update` |
| `insert_before` | Adds lines above a heading. A blank line above the heading stays there, below the new text | `vault:update` |
| `insert_after` | Adds lines after a whole section | `vault:update` |
| `replace_text` | Replaces exact text, in every place it occurs | `vault:update` |
| `set_properties`, `remove_properties` | Changes the named properties and no other byte. A name whose accent is stored in another way means the property that is there. Properties too unusual for that are refused | `metadata:write` |
| `move_file` | Moves or renames. Links in other notes are not rewritten, and the plan says how many there are | `vault:update` |
| `delete_file` | Moves the note to the trash the user chose. Behind the "Delete notes" switch as well | `vault:delete` |
| `edit_note` | Makes several of the edits above, all or none | What its edits need |

A heading is a list, matched against the end of its path of headings: `["Project A", "Tasks"]`. None
or more than one match is refused, with the headings the note has. So is a section whose end is not
certain, because a missed heading would delete text: use `replace_text` there. Line endings and a byte order mark
stay as the note has them.

`create_from_template` runs the template while planning, so the diff shows its result and apply writes exactly that.
It needs the "Templates" switch. A template that asks something (`tp.system.prompt` or `suggester`) is refused with
every question it met in `recovery`, with choices and defaults; send all of them in `answers`, by question, in one more call.
To find them all, the template runs on with made-up answers: the default, the first choice, or `1`. A question that only
comes up after a certain answer takes one call more. The second question with the same text is `Text (2)`. A run ends after
50 questions, and the list is cut at 4,000 bytes and says so. What a template may do is in [security.md](security.md#templates-are-programs).

Changing several notes takes several plans. Undoing `create_file` leaves the folders it made.

`replace_text` is the highest-risk operation and is deliberately narrow. It
requires an explicit occurrence count and refuses to operate on an ambiguous
match. The reference project implemented it as an unanchored first-occurrence
`String.replace`, which is close to the worst primitive to hand a language model.

## Concurrency: optimistic, not locks

Every write that can remove or replace text carries the revision the agent read, or the exact text it replaces, which must be in the
note exactly once. A write whose precondition fails is
rejected with `REVISION_CONFLICT` and nothing is written.

A pessimistic lock would serialise the team behind one file and convert
contention into timeouts and deadlocks. An agent can reason about a conflict and
re-read; it cannot reason about a lock timeout.

**Never silently overwrite a file changed after the agent read it.** The
reference project's append and patch paths were all unguarded read-modify-write
with no lock, no mtime precondition, and no atomic write, so any two concurrent
agents silently lost one of the two writes.

### After a conflict

The API refuses the stale write and names the current revision. What happens next is
the client's job, and the rule for a team is: re-read, re-plan against the new
content, and retry **at most twice**. If it still conflicts, or the new content
contradicts the edit, stop and report to the lead. The API never merges.

### Atomicity

`Vault.process()` checks and changes one note in a single step. Moving and deleting have no such
call in Obsidian, so the revision is read once more right before, and an edit made outside this API
in that instant could be missed. Creating has none either, so changes run one at a time inside the
plugin.

## Idempotency

Every mutating operation carries an `idempotency_key`, or is its own key (`change_note`). A retry after an ambiguous
failure must be safe, because that safety is what makes optimistic concurrency
practical — without it, a retried apply is indistinguishable from a double-apply.

Keys are scoped to the role credential, so a retry from a new session of the same agent
is still recognised.

A repeated key returns the original result, with a warning, rather than performing the work again. This
holds after a restart, for as long as the change is kept. A refused or failed attempt does not use the
key up. The same key with another change is refused.

Applying a change that already stands gives the first answer too, whatever the key. Telling the agent to plan
again would make the same change twice. `PLAN_EXPIRED` stays for a change that was undone since, and for another role.

## The change journal

The journal is the coordination substrate for concurrent writers, not a log.
With overlapping writers, undo is only well defined if the journal is ordered and
complete.

### Where it is, and for how long

One folder for each vault, outside the vault, in the user's application data folder. On a Mac:

```text
~/Library/Application Support/multi-agent-mcp/<hash of the vault path>/
  vault.json                 the vault path, the format version, the reserved sequence numbers
  journal-000001.jsonl       one JSON entry per line; a new file every 5 MB, 50 MB of text, or 7 days
  content/<sha256>           the text of a note before a change
```

Only the user can read it (`0700`, files `0600`). It is kept for up to 90 days or 500 MB, and the
oldest files go first. **Text deleted from a note stays there until then.** "Clear change history" in
settings removes it at once.

Undo needs that text, and plugin data sits in the sync path, which would copy it to every synced
device. What this costs, stated:

- The history is lost with the machine, and it is not in a vault backup.
- Each device has its own. A change made on one cannot be undone from another.
- Moving or renaming the vault folder starts a new one.

### What is written

Two lines for each change. The intent is forced to disk, together with the old text, **before** the
note is touched:

```json
{"v":1,"seq":4182,"at":1798140000000,"kind":"intent","change":"chg_7f3a","operation":"append_to_section","path":"Projects/Plan.md","to":null,"before":"sha256:ab…","after":"sha256:cd…","actor":{"actor_id":"sess_…","parent_id":"cred_…","tier":"session","client_id":null,"session_id":null},"key":"018f…","request_id":"req_…","undoes":null}
{"v":1,"seq":4183,"at":1798140000012,"kind":"result","change":"chg_7f3a","outcome":"applied"}
```

`outcome` is `applied`, `conflict`, `failed`, or `unknown`. **The format is frozen at version 1**,
because undo depends on entries written by earlier versions of this plugin.

- **After a crash**, an intent with no result is settled at the next start by reading the note. Its
  hash equals `after`: applied. It equals `before`: not applied. Neither: `unknown`, and never applied
  again.
- **A broken last line** is dropped. A broken line anywhere else stops all changes with
  `JOURNAL_UNAVAILABLE` until the user clears the history, rather than guessing.
- **No journal, no write.** If the intent cannot be stored, the note is not touched.
- **`seq` never goes back.** Numbers are reserved a thousand at a time, so a gap is normal after a
  restart and a repeat is a bug.

Session starts, context reads, and refusals share the sequence but stay in memory, in a window of
5,000. Reads can therefore never push out a change. `GET /v1/audit` shows both, one entry for each
change.
