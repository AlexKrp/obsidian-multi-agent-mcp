# Phase 2 tracker — Team reads

Goal: five agents read and search the vault at once, proven in real Obsidian. The phase is
defined in [roadmap.md](roadmap.md) and the team model in
[concurrency.md](concurrency.md#the-team-model).

| Task | What | State |
| --- | --- | --- |
| P2-1 | Release the in-flight slot on the five note-read routes | done |
| P2-2 | Check the two assumptions the load test rests on | next |
| P2-3 | `task e2e:load`: seed a large vault, run agents, report | planned |
| P2-4 | Run the matrix and record the results here | planned |
| P2-5 | Replace the scan's timer pause, only if P2-4 fails when hidden | conditional |
| P2-6 | Record the outcome, close the phase | planned |

## P2-1 — the slot leak

`admitVaultRead` took a slot and discarded the handle, so note, revision, structure,
properties, and links never released it. In real Obsidian the first read returned 200 and
later ones returned 429 until a restart. The suite missed it because the shared fixture's
`release` does nothing. `tests/contract/admission.test.ts` now runs all five routes over the
real limiter, on success and on a missing note. It failed 10 of 10 before the fix.

**Not yet re-checked in real Obsidian.** P2-4 does that.

## P2-2 — two assumptions to check first

1. **Separate identities without shipping test code.** Every real caller is `anonymous`, so
   five agents would share one slot. From the e2e CLI's `eval`, replace `plugin.runtime` on
   the live instance with a wrapper whose `admit` borrows a free identity from a pool
   (`agent-1` to `agent-N`) and returns it on `release`. `searchRuntime()` in `src/main.ts`
   reads `this.runtime` on every call, so the wrapper should take effect at once, and a
   plugin reload removes it. The runtime object is frozen: replace it, do not edit it.
2. **Hiding the window** from the same `eval`. The Electron window handle is expected to be
   reachable from the renderer. If it is not, hide the app by the harness's own process id,
   never by name, because the user's Obsidian may be running too.

If the first fails, stop and choose another way to supply identities. Do not add a test
switch to the shipped plugin.

## P2-3 — the load test

A new shell wrapper beside the other e2e scripts, which sources `scripts/e2e-env.sh`, so the live-vault guard
applies, plus one script. Opt-in, like the other `e2e:*` tasks, and outside `task verify`.

- **Vault:** 2,000 generated notes, about 3 KB each, with links and tags. Wait until
  Obsidian has indexed them all before measuring.
- **Listener:** off by default. Turn it on through `applyTransportSettings`.
- **Each agent loops:** one text search, two note reads, one links read. Every search query
  is unique, or the shared result cache hides the cost.
- **Record:** latency per route, refusals and whether the retry worked, partial results and
  their reason, slots held at the end, and long tasks from `PerformanceObserver`. Do not
  measure freezes with timers: a hidden window slows those too.

Watch the read budget. Five 2,000-file searches use exactly the global burst of 10,000, so
later rounds return honest `rate_limit` partials. Let the budget refill between runs, and
report those apart from deadline cut-offs.

## P2-4 — the matrix

| Window | Agents | Why |
| --- | --- | --- |
| Visible | 1, 3, 5, 10 | Normal use. 10 is information, not a gate |
| Just hidden | 1, 3, 5 | Timers may slow to about one per second |
| Hidden over 5 minutes | 5 | Timers may slow to about one per minute |

It passes at five agents when all of these hold. The thresholds are proposed, not settled:

- No search is cut off by the 5-second deadline.
- 95% of note reads finish within 1 second.
- Every refused request succeeds after the suggested wait.
- No editor freeze over 100 ms while the window is visible.
- No slot is held once the agents stop.
- Hidden searches take at most twice as long as visible ones.

### Results

None yet. Record the Obsidian version with them. The machine moved from 1.14.4 to 1.15.1
after the spike below, so its numbers may not carry over.

## P2-5 — if hidden search collapses

The scan yields with `window.setTimeout(0)` after every eight files, about 250 times for a
full 2,000-file search.

- Yield between batches with `MessageChannel` instead, in `src/main.ts` and in the default
  in `src/adapters/http/app.ts`.
- **Keep the timer for waiting.** `RequestGuard.waitForSlot` polls with the same yield, and
  a poll with no delay would burn CPU for up to two seconds. `searchRuntime().admit` in
  `src/main.ts` is where a different yield can be passed in.
- Rerun P2-4. Consider a child process only if this is not enough.

## P2-6 — closing

Record results here, correct the "Unproven when the window is hidden" paragraph in
[concurrency.md](concurrency.md), update the roadmap, reset the test vault, and stop the
isolated Obsidian. If a published limit looks wrong, bring the numbers to a decision first.

## Evidence: the October 2026 runtime spike

Measured inside a live plugin host on Obsidian 1.14.4, on 2026-10-12. Kept here because it
was otherwise recorded only in a chat session. The raw probe scripts were not kept.

| Probe | Result |
| --- | --- |
| 1,000 metadata cache lookups | 1 ms |
| 50 parallel `cachedRead` on one file | All succeeded, no throttling |
| 500 ms of solid compute | No timer ran: the event loop was fully blocked |
| Compute with `setTimeout(0)` pauses | Longest gap 59,998 ms |
| `node:worker_threads` | Unavailable: the host's V8 platform cannot create workers |
| `node:child_process`, 5×10⁸ iterations | 775 ms, longest main-loop gap 374 ms |

**Do not trust the 59,998 ms row as a cost of yielding.** It is suspiciously close to the
once-per-minute limit Chromium puts on timers in a hidden window. That is a hypothesis, and
P2-4 exists to settle it.
