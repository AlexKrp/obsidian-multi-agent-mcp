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

`plan_changes` accepts explicit operations and supports dry-run behaviour. It
requires only read scope: planning reads and computes, it does not mutate.

### 3. Inspect

The response includes files affected, a proposed diff, additions and deletions,
warnings, permission requirements, and whether approval is required.

### 4. Apply

`apply_changes` receives a plan id, an `idempotency_key`, `expected_revisions`
per file, and agent/session identity.

### 5. Verify

The response includes status, new revisions, applied changes, warnings, and an
undo reference.

### 6. Undo

`undo_changes` uses the change journal rather than trying to infer the previous
state from the current note.

## Structured operations

Explicit operations only:

```text
create_file          update_file          replace_file
replace_section      append_to_section    insert_before
insert_after         set_properties       remove_properties
replace_text         move_file            rename_file
delete_file
```

Each operation defines its required fields, permission scope, idempotency
behaviour, dry-run behaviour, conflict behaviour, whether missing targets are
created, and resulting revision behaviour.

`replace_text` is the highest-risk operation and is deliberately narrow. It
requires an explicit occurrence count and refuses to operate on an ambiguous
match. The reference project implemented it as an unanchored first-occurrence
`String.replace`, which is close to the worst primitive to hand a language model.

## Concurrency: optimistic, not locks

Every write carries an expected revision. A write whose precondition fails is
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

`Vault.process()` is atomic for a single file and **not** across several. An
operation spanning multiple files therefore reports a per-file result, and
partial failure is stated explicitly: what succeeded, what did not, and the undo
reference for each. It is never reported as an unqualified success.

## Idempotency

Every mutating operation carries an `idempotency_key`. A retry after an ambiguous
failure must be safe, because that safety is what makes optimistic concurrency
practical — without it, a retried apply is indistinguishable from a double-apply.

Keys are scoped to the role credential, so a retry from a new session of the same agent
is still recognised.

A repeated key returns the original result rather than performing the work again.

## The change journal

The journal is the coordination substrate for concurrent writers, not a log.
With overlapping writers, undo is only well defined if the journal is ordered and
complete.

Each entry records:

```text
seq              monotonically increasing
ts               timestamp
actor_id         from the credential, never from the request
client_id        agent-supplied hint
session_id       agent-supplied hint
idempotency_key
request_id
operation
path
previous_revision
new_revision
result
undo_ref
```

Read through `GET /v1/audit`, cursor-paginated and filterable by credential, path,
and operation.

**The format is settled before the first write ships.** Retrofitting ordering and
actor identity after writes exist is expensive, because existing entries cannot
be backfilled with the data that make undo sound.

### Durability

A journal that a restart erases cannot back `undo`, so these hold before the first
write ships:

- Write entries survive a plugin reload, a listener restart, and an Obsidian restart,
  and `seq` continues rather than starting again at 1.
- The intent is stored **before** the file is touched, and the result after. An intent
  with no result means the outcome is unknown, and is reported that way.
- Undo has the previous content, not only its revision. A hash cannot be reversed.
- Reads never evict writes. Write history has its own retention.
- Idempotency results survive a restart too, or a retry across one double-applies.

**None of this is built.** `src/core/journal.ts` is one in-memory window of 5,000
entries shared by reads and refusals.

### Where the journal lives

In a local file **outside the vault**, in the user's application data folder, one per
vault, readable only by that user.

Undo needs previous note content, so the journal holds vault text. Plugin data sits in the
sync path, which would copy that text, including text since deleted, to every synced
device. What this costs, stated:

- The journal is lost with the machine, and it is not in a vault backup.
- Each device has its own history. A change made on one cannot be undone from another.

The exact path and file format are chosen at the start of Phase 4.

## Verification

`apply_changes` reports what happened, not merely that it happened:

- Per-file success or failure
- The new revision of every file it touched
- Warnings, including anything it had to adjust
- An undo reference for every change made

An agent that is told "applied" without revisions cannot verify anything, and
cannot construct the next precondition.
