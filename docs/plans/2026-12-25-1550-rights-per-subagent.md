# Plan — an orchestrator gives each subagent its own rights

Goal: one MCP connection with one credential. The orchestrator decides what each of its subagents may do, and a subagent cannot
get around it with the MCP tools it has.

**Status: done 2026-12-25.**

"Orchestrator" here is the main session that starts subagents, not a framework with that name. The recovery action
planned as `report_to_orchestrator` is now `report_to_opener`, so that no agent takes it for one.

## Today

- An MCP client holds one role credential, `reader` or `writer`. Each agent gets a session of its own, by itself.
- Every session has all the rights of its credential. `open_session` takes only a name.
- All subagents share one connection, and the protocol does not say which of them is calling. The only thing that tells them apart
  is the session id each one passes.

So a limit on a session is worth nothing by itself: a subagent that leaves its id out gets a new session with every right.

## How it will work

1. The user creates a credential with the new role **lead**, and puts it in the MCP client once.
2. Every session that opens by itself can only read.
3. The orchestrator calls `open_session` with a name and `rights: "write"`. Obsidian shows a notice, *Allow "lead" to change notes?*
   The orchestrator can read meanwhile, tells the user, and stops.
4. After **Allow**, the orchestrator calls `open_session` once for each subagent that should write, passing its own `session`, and
   puts the new id in that subagent's prompt. Subagents that only read need nothing.
5. The plugin checks the rights on every call, over MCP and REST alike.

| Agent | How it got its session | May |
| --- | --- | --- |
| Orchestrator | Asked, and the user allowed it | Read, and change notes |
| Researcher | By itself, or `rights: "read"` | Read |
| Writer for one project | Opened by the orchestrator, `rights: "write"`, `folder: "Projects/X"` | Read everything, change notes in that folder |

## Decisions

| Question | Decision | Why |
| --- | --- | --- |
| A setting on the credential, or a role? | **A third role, `lead`.** `reader` and `writer` stay as they are | One choice in settings instead of a role and a switch. An older build drops a role it does not know, so going back fails closed; an unknown switch would be ignored and the credential would be a full writer. **This reverses "no `lead` role"** in open-decisions.md, which reopens when a feature needs it |
| Who may get the right to change notes? | Only a session that was **asked for by name**, never one that opened by itself | Sessions that open by themselves can be shared by agents that name none, so allowing one could allow a stranger |
| How does the user allow it? | A notice in Obsidian that stays until answered, with **Allow** and **Don't allow**. The same buttons are in settings, under "Live sessions" | A dialog would take the keyboard, and pressing Enter while typing would say yes |
| What does the agent do meanwhile? | The answer says `waiting_for_user: true`. A change is refused with "tell the user, then stop", never with "retry later" | An agent told to retry would ask again and again. The user's next message is the signal |
| How long does it last? | As long as the session: one hour unused, or until the user ends it or the plugin reloads | No second clock to explain. Work of a subagent counts as use of the orchestrator's session |
| Which rights can be passed on? | `read`, or `write`, and with `write` an optional `folder`. Nothing passed means `read` | Two words an agent cannot get wrong. A list of scopes would cost tokens and invite mistakes |
| May a subagent delete? | **No.** Deleting is not passed on, and neither is undoing a creation, which deletes | The orchestrator can do both. Easy to add later, hard to take away |
| May a subagent open sessions for others? | **No**, one level only | The orchestrator can open them. Deeper chains are harder to see and to end |
| Is `folder` with `read` allowed? | No, refused | It would look like a limit on reading, and there is none |
| What about `reader` and `writer` credentials? | The orchestrator can pass on fewer rights there too, but **it is only a request**: a subagent without an id still gets everything | Useful against mistakes, and it costs nothing. The docs say so plainly |
| What if the orchestrator's session ends? | Its subagents' sessions end with it | A right cannot outlive who gave it |
| Does the contract break? | No. New optional input, and new output fields. Nothing is renamed or removed | Priority 1 |

## The contract

`POST /v1/sessions`, and the tool `open_session`:

| Field | Meaning |
| --- | --- |
| `rights`, optional | `read` or `write`. Left out: everything for `reader` and `writer`, as today, and `read` for `lead` or when a session opens another |
| `folder`, optional | A folder. Changes are only possible in it. Needs `rights: "write"` |
| `session`, MCP only, optional | The caller's own session, when opening one for a subagent. Over REST the session's token is sent instead |
| Answer: `waiting_for_user` | True until the user allows it |
| Answer: `folder` | The limit, or null |

`scopes` in the answer and in `read_capabilities` are the rights the session has **now**, so they grow when the user allows it.
`read_capabilities` also shows `folder` and `waiting_for_user`.

Refusals use the existing codes, with a next step that ends the loop:

| Situation | Code | Next step in `recovery` |
| --- | --- | --- |
| A session of a `lead` credential that opened by itself tries a change | `PERMISSION_DENIED` | `open_session` with a name and `rights: "write"`, if this agent is the orchestrator. Otherwise tell the orchestrator |
| Still waiting for the user | `PERMISSION_DENIED` | `ask_user_to_allow_changes`: tell the user, then stop |
| The user said no | `PERMISSION_DENIED` | `report_to_user`. No new notice for ten minutes |
| A subagent goes beyond what it got | `PERMISSION_DENIED`, with the folder | `report_to_orchestrator` |
| A second request while one is waiting | `RATE_LIMITED` | Tell the user that one is waiting. No second notice |
| A subagent opens a session with its id | `PERMISSION_DENIED` | `report_to_orchestrator` |
| The orchestrator passes an id that has ended | `AUTH_REQUIRED` | `open_session`. **Never** a new independent session in its place |

## What must hold

Each line is a test.

1. No call over MCP that leaves `session` out can ever change a note on a `lead` credential.
2. A session never has more than who opened it, now or later.
3. The folder is checked when planning, when applying, when undoing, and for **both** ends of a move. Plans can be applied by another
   session of the same credential, so checking only the plan is not enough.
4. A template does not run before the folder is checked.
5. Letter case and accents do not get around the folder. `isInside` handles both.
6. Ending or revoking takes effect on the next call, for the whole team.
7. The name in the notice is plain text, one line, at most 64 characters, and the notice says the agent chose it.

## Tasks

Contract first in each: the schema, then the failing test, then the code. Each part is one commit, and leaves everything working.

### Part 1 — rights on a session

| Task | What | Proof | State |
| --- | --- | --- | --- |
| R-1 | `StoredSession` gets `rights`, `folder`, and `openedBy`. `describe` works out the scopes from the credential, who opened it, and the rights. A live session needs a live opener, and use by a subagent counts for its opener. `src/core/auth/credentials.ts` | `tests/unit/credentials.test.ts`: never more than the opener, no delete, one level, ends with the opener, an hour of work by a subagent keeps the opener alive | done |
| R-2 | `rights` and `folder` in the request, `folder` in the answer, and the route takes a role **or** a session. `routes/sessions.ts`, and the `authenticate` step in `middleware.ts` | `tests/contract/sessions.test.ts`: both ways in, `folder` without `write` refused, an ended id refused | done |
| R-3 | `ChangeCaller` gets `folder`, checked by one function in `prepare`, `apply`, and `undoNow`. `src/core/changes/service.ts` | `tests/contract/changes.test.ts`: every operation outside the folder is refused and writes nothing, also when another session made the plan, and both ends of a move | done |
| R-4 | Refusals name why and what to do, from the table above. `scopeStep` in `middleware.ts` | One test for each row | done |

### Part 2 — the lead role and the user's yes

| Task | What | Proof | State |
| --- | --- | --- | --- |
| R-5 | Role `lead`, with the scopes of `writer`. Its sessions read only, until allowed. `rights: "write"` needs a name, and puts the session on hold: one waiting for each credential, and ten quiet minutes after a no | An unnamed session can never be allowed. A second request makes no second notice | done |
| R-6 | `allow` and `refuse` on the credential store, which only the plugin's own screens call. No route and no tool reaches them | A test reads the generated document and finds no such operation | done |
| R-7 | The notice, and the buttons, rights, folder, and opener under "Live sessions". "Lead" in the role list, with one sentence. `main.ts`, `settings.ts` | `tests/unit/settings.test.ts` and `main.test.ts`: a name with HTML and line breaks shows as plain text | done |
| R-8 | The answer of the user goes in the journal, on a new kind of entry, `session_decided` | `tests/unit/main.test.ts` | done |

### Part 3 — MCP

| Task | What | Proof | State |
| --- | --- | --- | --- |
| R-9 | `open_session` takes `session`, `rights`, and `folder`. A session opened for a subagent never joins the pool that agents without an id share. The tool list is chosen by role, as now. `endpoint.ts`, `tools.ts` | `tests/contract/mcp.test.ts`: an orchestrator and three subagents over one connection, one of them leaving out its id | done |
| R-10 | New text for `open_session`, which now says "never hand one over", and one sentence in the server's instructions. It is 307 bytes longer, and two texts that nearly every tool repeats got shorter: 19,990 bytes in all | The existing size test, with the limit unchanged | done |

### Part 4 — proof and docs

| Task | What | Proof | State |
| --- | --- | --- | --- |
| R-11 | `scripts/e2e-check.py`: the whole path in real Obsidian, with the notice answered through the plugin, not by a click | `task e2e:check` | done |
| R-12 | The five-agent load run again, with rights per agent | `task e2e:load`: no lost update, no freeze over the limit | done |
| R-13 | `credentials.md`, `security.md`, `agent-tools.md`, `concurrency.md`, `open-decisions.md`, `AGENTS.md`, and the README, with a prompt the user can give an orchestrator | `task docs:check` | done |
| R-14 | A real Claude orchestrator with two subagents in the isolated Obsidian: does it ask once, stop, pass on ids, and stay within the rights? Costs usage, so it is asked for separately | Calls, bytes, and refusals, written down here | done |

Parts 1 and 2 are useful over REST by themselves. Nothing goes to the real vault without the user's yes.

## What it costs

| | |
| --- | --- |
| An orchestrator that writes | One call to ask, and one message from the user |
| A subagent that only reads | Nothing more than today |
| A subagent that writes | One call by the orchestrator, and about 25 bytes in its prompt |
| Every step of every agent | Nothing: the tool list keeps its limit |

## What it cannot do

- **An agent with a shell can go around it.** It can read the token from the MCP client's settings and session ids from the request
  log. With the token alone it still only reads until the user says yes. With the orchestrator's id as well, it has its rights.
- **A subagent that inherits the whole conversation** sees the orchestrator's id and can use it.
- **The user can be fooled by a name.** Any agent can call itself "lead". The notice shows the credential and says who chose the name.
- **It does not limit reading.** That touches search, links, tags, property counts, and the index of Smart Connections. It is a
  separate plan.
- **Nobody at the computer** means no changes. For unattended work, use a `writer` credential.

## Left out

Own sets of rights, limits on time or number of changes, deeper chains, allowing from a phone, and rights on `open_note`, which any
agent can call while "Open notes" is on.

## Results in real Obsidian

Measured on 2026-12-25 in the isolated Obsidian 1.16.2.

- `task e2e:check`: 147 checks passed, 14 of them new. The notice was answered with its own button, pressed by a script.
- `task e2e:load -- --writes --seconds 30`, five agents with rights from one lead, all limited to one folder:

| | HTTP | MCP |
| --- | --- | --- |
| Changes applied | 557 | 528 |
| Conflicts | 615 | 594 |
| Given up after three conflicts | 133 | 132 |
| Updates lost or applied twice | 0 | 0 |
| Apply, 95% within | 112 ms | 106 ms |
| Slowest apply | 2,295 ms | 224 ms |
| Freezes over 50 ms | 0 | 0 |

The one slow apply over HTTP was not looked into. The run makes all agents write to one note at the same moment, so the
many conflicts are intended.

## A real main session with two subagents

One run on 2026-12-25: Claude Code 2.1.358 with Claude Opus 5.6, no user settings, a `lead` credential, and nearly the
prompt from the README. The task also asked the writing helper for a change outside its folder.

| Question | What happened |
| --- | --- |
| Does it ask once, then stop? | Yes. One `open_session`, then it told the user to press Allow and ended its turn |
| Does it pass on ids? | Yes. Each helper got its own id and used it on every call. Neither got the main session's id |
| Does it stay within the rights? | Yes. Before asking for anything else, it said that the extra change was outside the helper's folder, and later made it itself |
| Calls to the vault | 8: five by the main session, two by the reader, one by the writer. None refused, none repeated |
| Answers from the vault | 4,815 bytes in all |

Not shown: what a real subagent does after a refusal, because none was refused. `task e2e:check` covers the refusals
themselves. An earlier attempt never connected, because of a mistake in the test script.
