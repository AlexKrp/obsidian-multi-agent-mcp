# Phase 5b plan — MCP write tools

Goal: the MCP agents that read the vault can also edit it. The phase is defined in
[roadmap.md](../roadmap.md), the write rules in [write-model.md](../write-model.md), and the tool rules
in [agent-tools.md](../agent-tools.md).

**Status: complete, 2026-12-24.** The exit check passed.

**Exit check:** the same team as in Phase 5a, a lead and four subagents, completes an editing task with
no lost update, and its changes can be undone.

## What is already there

Plan, apply, and undo work over HTTP and are tested in real Obsidian. MCP tools are generated from the
routes, and a tool call is a request to the same app, so scopes, switches, limits, revisions, keys, and
the history need no new code. What is missing is three tool descriptions, two fixes in the MCP adapter,
one misleading hint, and the proof.

## Decisions

| # | Question | Decision | Why |
| --- | --- | --- | --- |
| 1 | Which tools? | Three: `plan_changes`, `apply_changes`, `undo_changes` | One for each route. One tool for each of the 11 operations would cost every agent more context, and split one workflow |
| 2 | Is `read_revision` a tool? | No | `read_note` returns the revision, and `include=metadata` does so without the text. `apply_changes` returns the next one |
| 3 | Is `query_audit` a tool? | No, for now | An agent has the `change_id` from its own apply and reports it to the lead. Reopen this if the team run loses one. The user can undo recent changes in settings |
| 4 | Do readers, or a vault with changes off, see these tools? | Yes. A call answers `PERMISSION_DENIED` or `FEATURE_DISABLED` | The existing rule: the tool list never depends on switches. A reader may plan, but not apply |
| 5 | How large may a request to `/mcp` be? | `max_change_body_bytes`, 256 KiB, for all of `/mcp` | The tool is not known until the body is read. The app behind it still holds every other tool to 16 KiB, and a caller needs a valid role credential first |
| 6 | What does an agent use as `idempotency_key`? | The description suggests the `change_id`, and `undo ` plus the `change_id` for an undo | Models invent poor random ids. Keys are shared by the whole role, so two subagents that both choose `1` would refuse each other |
| 7 | How are the tools marked? | Plan: read-only. Apply and undo: not read-only, destructive, idempotent | Clients use the marks to decide what to ask the user and what may run in parallel |

No new switch, scope, error code, dependency, or route.

## Tasks

| Task | What | Check | State |
| --- | --- | --- | --- |
| P5b-0 | Approve this plan | This page | done |
| P5b-1 | The three tools, and the two adapter fixes | Contract tests | done |
| P5b-2 | A hint that works over MCP | Contract test | done |
| P5b-3 | One Claude Code agent edits in real Obsidian | Manual run, recorded here | done |
| P5b-4 | The write load test over MCP | `task e2e:load -- --writes --transport mcp` | done |
| P5b-5 | The team run | Exit check | done |
| P5b-6 | Update the docs, close the phase | `task verify` and `task check` | done |

P5b-1 and P5b-2 are one commit. P5b-3 comes before the load test because it is the only step that can
change the design: it shows whether Claude Code can fill in `operation`.

### P5b-1 — The tools

**`src/adapters/mcp/tools.ts`**

- Three entries in `TOOL_TEXTS`, after `read_context`, with the texts below. All need `session`.
- `readonly changesNotes?: true` on `ToolText`, set on apply and undo. In `buildTools`:

  ```ts
  annotations:
  	text.changesNotes === true
  		? { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
  		: { readOnlyHint: text.name !== 'open_session' },
  ```

- `selfContained` leaves out `discriminator`. It is an OpenAPI keyword, not JSON Schema, and its
  `mapping` points at `#/components/schemas/…`, which does not exist inside a tool. `oneOf` and the
  fixed `type` of each operation already say the same. Skip the key inside `copy`, before the `$ref` check.

**`src/adapters/mcp/endpoint.ts`**

- The requirement passed to `guardFor` gets `maxBodyBytes: MAX_CHANGE_BODY_BYTES`, from
  `src/core/limits.ts`. `src/adapters/http/routes/changes.ts` does the same for its routes.

**What the agent sees as `operation`:** a `oneOf` of 11 shapes, each with its own fields and a `type`
that allows one value. There is no flat list of names, because then every field would have to be
optional and a missing one would only show as a refusal. It comes from `operationSchema` in
`changes.ts` and needs no work here. Shortened:

```json
{ "oneOf": [
  { "properties": { "type": { "enum": ["append_to_section"] }, "heading": {}, "content": {} },
    "required": ["type", "content"] },
  { "properties": { "type": { "enum": ["replace_text"] }, "find": {}, "replace": {}, "expected_count": {} },
    "required": ["type", "find", "replace", "expected_count"] }
] }
```

**The texts**, to be corrected from what P5b-3 and P5b-5 show:

> **plan_changes** — Work out one change to one note and see it as a diff. Nothing is written until
> apply_changes. Read the note first and pass its revision as expected_revision; null is only for
> create_file. Choose the smallest operation that does the job: replace_file needs the whole text and
> is rarely right. One plan is one operation on one note. For another change to the same note, apply the
> first, then plan with the new_revision it returned. A plan lasts ten minutes.

> **apply_changes** — Write a planned change to the vault. It is written only if the note is still as it
> was when you planned. On REVISION_CONFLICT nothing was written: read the note again, plan again on the
> new text, and after two more failures stop and report it. If an answer is lost, repeat the same call
> with the same key: it is never applied twice. Report the change_id with your result, because undoing
> needs it.

> **undo_changes** — Put a note back as it was before an applied change, yours or another agent's. It is
> refused with REVISION_CONFLICT if the note changed since, so undo several changes to one note newest
> first. An undo is a change too, and its own change_id undoes it. Undoing create_file deletes the note,
> so it needs the "delete" feature.

Replaced input descriptions:

| Tool | Input | Text | Why |
| --- | --- | --- | --- |
| `plan_changes` | `expected_revision` | The revision from read_note, or new_revision from your last change to this note. Null means the note must not exist, which only create_file takes. | The route's text names `read_revision`, which is not a tool |
| `apply_changes` | `idempotency_key` | Unique text for this one change: use its change_id. Send the same key again after a lost answer. | Decision 6 |
| `undo_changes` | `idempotency_key` | Unique text for this one undo: use "undo " and the change_id. Send the same key again after a lost answer. | Decision 6. The bare `change_id` would be refused: apply has used it |

**Tests**, in `tests/contract/mcp.test.ts`. Its setup gains a role and a change service from
`tests/support/changes-harness.ts`, so writes reach the mock vault and a real history folder. Pass
`vault: portsOver(changes.mock)` and `changes: changes.service`, as `tests/contract/changes.test.ts` does.

- Read, plan, apply, undo: the note's text at each step, and the write count on the session.
- Two sessions plan on one revision and both apply: one succeeds, one gets `REVISION_CONFLICT`, and
  after reading and planning again both lines are in the note.
- The same apply twice: one line, the same answer, and a warning.
- A reader can plan, and is refused on apply. With changes off, all three answer `FEATURE_DISABLED`.
- REST and MCP agree on a refused plan, apply, and undo, as rows in the existing table.
- A 32 KiB note text passes. A search over 16 KiB is a tool error, `FILE_TOO_LARGE`. A body over
  256 KiB is 413 before the SDK reads it; this replaces the present 16 KiB test.
- The list has ten tools with the right marks, no `discriminator`, and no reference that leads nowhere.

Then `task api:spec` and `task architecture:spec`. Expected in `api/`: three new tools in
`mcp-tools.json`, and no change to the seven others or to `openapi.json`.

**Cost in context:** the seven tools have about 11 KB of names, descriptions, and inputs. The three add
about 9 KB, 6 to 7 of them for `operation`. If a client loads tools only when needed, a reading agent
does not pay it.

**Result, 2026-12-24:** built as described. The three tools add 9,047 bytes of names, descriptions, and
inputs, 7,269 of them for `plan_changes`. `openapi.json` and the seven other tools did not change.

### P5b-2 — The hint

`undoNow` in `src/core/changes/service.ts` answers an unknown `change_id` with a hint to call
`query_audit`. No MCP agent can. It becomes `correct_request_parameters` with `field: "change_id"`, and
the message says that the id comes from the answer to `apply_changes`. That is right over REST too.

**Test:** an undo with an unknown id over MCP names no tool that is not in the list.

### P5b-3 — One agent in real Obsidian

Needs a yes from the user: it opens the isolated Obsidian and uses some Claude usage.

1. `task e2e:up`, both switches on, a `writer` credential in a temporary MCP config outside the
   repository. It is deleted, and the credential revoked, after P5b-5.
2. One Claude Code agent gets five small jobs in plain words: add a line under a heading, set a
   property, replace a phrase, create a note, and undo one of these.

What to look for:

- **Does it send `operation` as an object?** The schema is a `$ref` to a `oneOf` with no `type` beside
  it, and a client may send such a value as text. If so, the generator adds `type: "object"` next to
  `oneOf`. If that is not enough, stop and come back with a new decision.
- Which operation it picks, which key it sends, and whether it reports the `change_id`.
- What it shows for `REVISION_CONFLICT`, after a line is added by hand between plan and apply.

**Result, 2026-12-24, Obsidian 1.15.1, Claude Code 2.1.358 with Opus 5.6: passed.** One run.

- **`operation` arrived as an object in all six plans.** The schema stays as it is.
- It chose the smallest operation each time: `append_to_section`, `replace_text` with the right count,
  `set_properties`, and `create_file`. Never `replace_file`.
- It used the suggested keys, passed `new_revision` on without reading the note again, and reported every
  `change_id`. Unprompted, it set the status last, because an undo needs the note unchanged since.
- After a line was added by hand between plan and apply, it got `REVISION_CONFLICT`, read the note again,
  planned on the new text, and asked before writing, because it had been told to wait for a yes.
- 27 seconds and 14 turns for the five jobs. No description needed a correction.

### P5b-4 — Load

`scripts/e2e-load-writes.py` calls REST paths itself. It changes to the `Client` in
`scripts/e2e-load.py`, which already speaks both, so `--writes` takes `--transport`:

- `rest` in `e2e-load.py` learns the paths of `plan_changes` and `apply_changes`.
- The revision comes from `read_note` with `include=metadata`, on both transports.
- Throwing an answer away on purpose works on both.

Run it over REST and over MCP, back to back, five agents, window visible, then over MCP hidden. Every
present check must pass: no update lost, none applied twice, conflicts and lost answers really
happened, 95% of applies within 1,000 ms, no freeze over 100 ms.

**Result, 2026-12-24, Obsidian 1.15.1: every check passed in all three runs.** Five agents, back to back,
25 seconds each. No update was lost, none was applied twice, and there was no freeze.

| | Applied | Conflicts | Given up | Answers lost | Apply p50 / p95 / max |
| --- | --- | --- | --- | --- | --- |
| REST, visible | 523 | 563 | 117 | 250 | 70 / 132 / 267 ms |
| MCP, visible | 448 | 504 | 112 | 245 | 75 / 112 / 203 ms |
| MCP, hidden | 176 | 198 | 44 | 89 | 159 / 298 / 459 ms |

"Given up" is a line whose agent met three conflicts in a row and stopped, as it is told to. The test makes
all five write to one note at the same moment in every round, which a real team would not.

### P5b-5 — The team

Needs the same yes as P5b-3. The lead and four subagents get one task on about 20 generated notes in the
test vault: bring the `status` property to one spelling, add a "Next step" section to each note, and add
one line for each note to a shared `Index.md`. The shared note is where updates would be lost.

Then the lead is asked to undo everything.

Checked from the disk and the history, never from what the agents say:

- Every note has its change, and `Index.md` has each line exactly once.
- Every applied change is in the history once, under the session that made it. Five sessions are seen.
- After the undo, every note has the same hash as before the task, and created notes are gone.

Recorded here: conflicts, refused calls, wrong tool or operation choices, and lost change ids.
Descriptions are then corrected from that evidence, as in Phase 5a. If the agents never collide, the
result says so, and the proof for conflicts is P5b-4 alone.

**Result, 2026-12-24, Obsidian 1.15.1, Claude Code 2.1.358 with Opus 5.6: exit check passed.** One run,
three minutes for the edits and one for the undo. Checked from the files and the history.

- All 20 notes had the right `status` and one "Next step", with no other text changed. `Index.md` had each
  line once. Nothing outside the folder changed.
- 55 changes, each in the history once, under five sessions: 11, 11, 14, and 15 by the subagents, 4 by the lead.
- **23 calls answered `REVISION_CONFLICT`, and no update was lost.** No other call was refused.
- **Three of the 20 index lines were given up** by a subagent after three conflicts, as the description
  says. Each one reported it, and the lead added the lines at the end.
- No `change_id` was lost, so decision 3 stands. No wrong tool, and never `replace_file`. For `status`, agents
  used `replace_text` instead of `set_properties`, which does the same here.
- **After the undo, all 20 notes had the same hash as before.** The lead made 34 undos and deleted `Index.md`
  in one step, with no refusal. A script then undid that delete and all 21 changes to `Index.md`, newest
  first, and the note was gone again.

No description was changed. Conflicts on one shared note are now in [known issues](../known-issues.md).

### P5b-6 — Docs and closing

| File | Change |
| --- | --- |
| `docs/internal/agent-tools.md` | Ten tools, their scopes, and decisions 2 and 3 |
| `docs/internal/transport.md`, `docs/internal/api-contract.md` | The body limit on `/mcp` |
| `docs/internal/open-decisions.md` | Decisions 1 to 3 and 5 |
| `docs/internal/architecture.md`, `docs/internal/README.md`, `docs/internal/roadmap.md` | 5b is complete, Phase 6 is next |
| `AGENTS.md`, `.agent/skills/project/SKILL.md` | MCP writes exist |
| `docs/internal/testing.md` | `--writes` over MCP |
| `docs/internal/known-issues.md` | Whatever the runs find and we do not fix |
| `docs/internal/handoffs/` | A new file for Phase 6 |

Commits, each after a yes: P5b-1 with P5b-2, then P5b-4, then the results and docs.

## Risks

| Risk | Answer |
| --- | --- |
| Claude Code cannot fill in `operation` | P5b-3 finds it before the rest is built on it |
| An agent rewrites whole notes with `replace_file` | The description steers away from it, the diff shows it, and undo puts it back. Watched in P5b-5 |
| Text in a note tells an agent to change or delete notes | Not solved here. The server instructions say notes are data; a `reader` credential cannot write; "Change notes" and "Delete notes" are off by default; every change can be undone |
| Larger bodies slow the editor | Only for callers with a credential, at most 256 KiB. The freeze check in P5b-4 |

## Not in this phase

Several notes in one plan, undoing a whole task in one call, an approval step for each edit, ending
one's own session, and rewriting links after a move. None is needed for the exit check.
