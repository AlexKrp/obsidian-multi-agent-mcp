# Plan: one next step after a conflict, and one that works

Goal: an agent that does exactly what a `REVISION_CONFLICT` says, and nothing else, ends up in a good place.

**Status: built and committed on the local branch `fix/conflict-hints`. H-8 waits for the user's yes.**

## The problem

Seen in Obsidian 1.16.2 on 2027-01-01, over MCP and HTTP. An agent adds a line with an old revision, and the refusal holds:

```json
"message": "... Send the same change with expected_revision \"any\": it needs no read.",
"recovery": {
  "action": "read_latest",
  "tool": "read_note",
  "parameters": { "path": "Alpha Note.md", "current_revision": "sha256:...", "expected_revision": "any" }
}
```

1. **The call is refused.** `read_note` answers `Not a field of this request: current_revision, expected_revision.` Without the way out by
   `"any"`, it is the same with `current_revision` alone.
2. **Two opposite instructions.** The message says that no read is needed, the action says to read.
3. **A tempting shortcut.** With `current_revision` at hand, an agent can write over text that it has never seen.

No note is harmed: the write is refused correctly. The request logs on this Mac, all from 2026-12-26, hold 4 conflicts in 1,796 requests. In the
three with a later call, that call worked. So this is rare, and no agent is known to have been caught by it.

## What each conflict will say

| Conflict | `action` | `tool` | `parameters` | Where it ends |
| --- | --- | --- | --- | --- |
| `change_note` adds text, or corrects exact text with `expected_count` 1 | `send_again_with` | `change_note` | `path`, `expected_revision: "any"` | The change is made once, and the other agent's text stays |
| Any other change, a plan, an apply, an undo | `read_latest` | `read_note` | `path` | The agent sees the note as it is now, and decides |
| The path is taken, or the note is gone | `read_latest` | `read_note` | `path` | The note that is there. If there is none, `NOTE_NOT_FOUND`, whose hint finds it by name |
| It is not known whether the change was written | `read_latest` | `read_note` | `path` | The agent looks first. Never `"any"`: that could write it twice |

`send_again_with` means: the same call as before, with these fields in place of the old ones. The operation is not sent back, because the agent has
it and would pay for it twice.

## Decisions

| Question | Decision | Why |
| --- | --- | --- |
| Keep `current_revision` somewhere else in the answer? | No, remove it | `read_note` returns it together with the text. Alone it only helps to skip the read |
| Let `read_note` ignore unknown fields? | No | It would hide real mistakes, such as `limit: 5` returning a whole note |
| Is this a breaking change of `v1`? | No, a repair. Decided by the user on 2027-01-01 | The schema leaves `action` and `parameters` open, and `api/` does not change. But a program that reads `current_revision`, or waits for `read_latest` in the first case, must change. The changelog says so plainly |
| New wording in the tool descriptions? | No | "try again with "any" if recovery offers it, else after a read" stays true, and the list of tools has a size limit |

## The code

Only `src/core/changes/service.ts`:

- `conflict()`: `parameters` holds only `path`. The current revision goes to `details`, which never leaves the plugin.
- `offeringAny()`: takes the path, and returns the first row of the table. It still acts only if `details.current_revision` is a text, so a note that
  is gone and a write with an unknown result keep the read.
- `requireState()`: a taken path is called taken, also when the note there could be read. The user asked for this too.
- The other messages stay as they are.

## Tasks

| # | Task | Done when | State |
| --- | --- | --- | --- |
| H-1 | Tests first, in `tests/contract/changes.test.ts`. They merge `recovery.parameters` into the refused call, or send them to `GET /v1/note`, and look at the note | They fail on today's code, for the reason above | done: all failed first |
| | Adding and correcting: somebody else changes the note first, then the hint is followed | The change is there once, and so is the other text | |
| | `replace_section`, `replace_text` with a count of 2, plan, apply, undo, a taken path | `recovery` is exactly the read with `path`, and the read answers 200 | |
| | A note that is gone, and a name taken in other letter case | The read answers 404, and its own hint finds the note if there is one | |
| | A write with an unknown result | Still a read, never `"any"` | |
| H-2 | The same over MCP, in `tests/contract/mcp.test.ts`: call `recovery.tool` with `recovery.parameters` | The tool accepts them | done |
| H-3 | The change in `service.ts`. Two old checks expect `current_revision` (`changes.test.ts`, lines 144 and 779) and change with it | H-1 and H-2 pass, and `task contract:check` shows no change in `api/` | done |
| H-4 | `scripts/e2e-check.py`: the check "a conflict offers the way without a read" also follows the hint, and a second one follows the read | `task e2e:check` has no failure in real Obsidian | done: 229 of 229, twice. An earlier run stopped at a known fault of the test script, after these checks had passed |
| H-5 | Docs: `write-model.md` (the sentence on `"any"` in the recovery), `api-contract.md` (the conflict row), `docs/guide/troubleshooting.md`, and `CHANGELOG.md` under `## Unreleased` | `task docs:check` | done |
| H-6 | The full gate: `task verify`, then `task check` | Both pass | done |
| H-7 | Commit on the branch `fix/conflict-hints`, without the user's own open change and the JSON and YAML files | The user sees the result before anything is pushed | done |
| H-8 | Pull request, merge, release 0.5.1, real vault | **Each needs the user's yes.** The squash message is checked before the merge, and every run on the commit is green | open |

## Risks

- **Writing twice.** `"any"` must never be offered when the first write may have happened. That rule exists and has a test, and H-1 keeps it.
- **A busy note.** A change sent with `"any"` is refused only if the note changes during three tries in a row. Then the hint repeats the same call,
  which is right, and the tool description ends it after two.
- **Clients that know the old answer.** See the decisions. None is known.

## Left out

- **Hints of other errors.** Some use `parameters` to name the wrong field, such as `{"field": "query"}`, with the action
  `correct_request_parameters`. They ask for a corrected request, not for that call. Following each of them to its end is work of its own.
- **Runs with a real Claude** (`task e2e:eval`). They cost money, and the tests already follow the hints to the letter.
- **The article in Notion.** Its open point about this hint can be ticked after the release. That is the user's page.
