# Write model

Writes should use a plan/apply workflow rather than ambiguous direct patches.

## Workflow

### 1. Read

The agent reads a note and receives its revision or content hash.

### 2. Plan

`plan_changes` accepts explicit operations and supports dry-run behavior.

### 3. Inspect

The response includes:

- Files affected
- Proposed diff
- Additions/deletions
- Warnings
- Permission requirements
- Whether approval is required

### 4. Apply

`apply_changes` receives:

- Plan ID
- Idempotency key
- Expected revisions
- Agent/session identity

### 5. Verify

The response includes:

- Success or failure status
- New revisions
- Applied changes
- Warnings
- Undo reference

### 6. Undo

`undo_changes` uses the change journal rather than trying to infer the previous state from the current note.

## Structured operations

Prefer explicit operations:

```text
create_file
update_file
replace_file
replace_section
append_to_section
insert_before
insert_after
set_frontmatter
remove_frontmatter
replace_text
move_file
rename_file
delete_file
```

Each operation must define:

- Required fields
- Permission scope
- Idempotency behavior
- Dry-run behavior
- Conflict behavior
- Whether missing targets are created
- Resulting revision behavior

## Concurrency

The API must prevent silent lost updates:

- Per-file revision or content hash
- `If-Match` or `expected_revision`
- Idempotency keys
- Atomic multi-file operations where possible
- Explicit conflict responses
- Change journal for undo and audit

Never silently overwrite a file changed after the agent read it.
