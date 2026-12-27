# Phase 3 tracker — Roles and sessions

Goal: you decide what agents may do, and see who is connected. The phase is defined in
[roadmap.md](roadmap.md) and the design in [credentials.md](credentials.md).

| Task | What | Check | State |
| --- | --- | --- | --- |
| P3-1 | One journal per plugin, and no port held after an unload during a bind | `tests/unit/main.test.ts` | done |
| P3-2 | Role store, saved with the settings | `tests/unit/credentials.test.ts`, `tests/unit/main.test.ts` | done |
| P3-3 | Session store and `POST /v1/sessions` | `tests/contract/sessions.test.ts` | done |
| P3-4 | Login check on every route but discovery | `tests/contract/sessions.test.ts` | done |
| P3-5 | Attribution: `parent_id`, `session_opened`, read counts and last note | `tests/contract/sessions.test.ts` | done |
| P3-6 | Settings screen | `tests/unit/settings.test.ts` | done |
| P3-7 | `task e2e:load` opens real sessions; run it in real Obsidian | `task e2e:load -- --agents 5` | done |
| P3-8 | Record the outcome, close the phase | Exit check below | done |

**Exit check:** two sessions from one role credential appear separately, each with its own
limits. A `reader` is refused every write scope. Revoking the role ends both on their next
request.

**Met on 2026-12-24.** The contract tests prove all three on the real app and the real
limiter. The load test confirms in real Obsidian that every agent is its own session with
its own read count, and that revoking the role ends them all.

## Load test results

Obsidian 1.15.1, five agents, each with its own session from one `reader` role, 2,000 notes.
Times are milliseconds.

| Window | Search p50 / max | Note p95 / max | Searches cut off at 5 s | Ten timers | Pass |
| --- | --- | --- | --- | --- | --- |
| Minimized during the run | 4712 / 5138 | 296 / 353 | 3 of 25 | 432 | no |
| Minimized at the start, restored partway | 2408 / 7612 | 148 / 153 | 2 of 25 | 384 | no |
| Visible throughout, 3 rounds | 2399 / 4797 | 24 / 26 | 0 of 15 | 18 | yes |
| Visible throughout, kept on top | 2426 / 4843 | 31 / 38 | 0 of 25 | 18 | yes |

The session checks passed in all four. The first two rows are not a session problem:

**Minimizing Obsidian slows searches until they are cut off.** Switching one window back and
forth three times, 50 timer pauses took 11 to 16 seconds minimized and 0.2 seconds restored.
Plain computation was also two to six times slower. Fifty `MessageChannel` pauses took 2 ms
either way. A search pauses about 500 times, so it ran out of time and said so with an
`omitted` entry. Phase 2 missed this because it hid the window with Electron's `hide()`,
which leaves `document.visibilityState` at `visible`; minimizing turns it to `hidden`.

### Fixed: the scan pauses by message

The scan now yields with `MessageChannel`. Waiting for a free search slot keeps the timer.
Same setup, five agents:

| Window | Search p50 / max | Note p95 / max | Refused or cut off | Pass |
| --- | --- | --- | --- | --- |
| Visible | 206 / 1349 | 31 / 35 | 0 of 25 | yes |
| Just minimized | 2033 / 3194 | 295 / 297 | 0 of 20 | yes |
| Minimized over 5 minutes | 1545 / 3195 | 291 / 349 | 0 of 20 | yes |

**The margin while minimized is limited.** Five agents need up to 3.2 of the 5 seconds at
2,000 notes, so a clearly larger vault can still be cut off. The Phase 6 index is the answer
to that, not a longer deadline.

One search before the fix was also cut off just after the window was restored. It was not
reproduced, and its cause is unproven.

## What was settled while building

- **Roles are a field of `PluginSettings`.** Every settings change already carries the whole
  object, so no save can drop them. A malformed record is ignored on load, never repaired: a
  missing expiry must not turn into "never expires".
- **Revoking deletes the record.** `credentials.md` had a `revoked_at` field that nothing
  would have read. The journal keeps the id.
- **Every login refusal on a vault route is identical.** No token, a wrong one, an expired
  session, and a role credential all get `AUTH_REQUIRED` with the `open_session` hint, so
  nothing can be probed and a timed-out agent learns what to do.
- **`GET /v1/capabilities` never refuses a token.** An unusable one simply gets no `caller`
  block, and `authentication_required` says whether that matters.
- **`caller` gained `expires_at` but not `last_used_at`.** For a session it would always be
  the time of this very request.
- **Tests keep the anonymous caller.** It stays the default of `createApp`, which listens on
  nothing. Only `src/main.ts` composes the real login.
- **An unload during a bind no longer leaves the port held.** The Obsidian audit's OBS-API-003
  was recorded as fixed in Phase 1, but only OBS-API-004 was. A bind that finishes after the
  plugin unloaded, or after a newer bind started, now stops itself.

## Left for later

- **The write count.** Nothing can write yet, so it arrives with the first write in Phase 4.
- **An agent cannot end its own session.** It times out, or the user ends it. Ten live
  sessions per role absorbs crashed agents. Add a route if real use hits the cap.
- **Two synced devices.** Settings are read once at load, so a role revoked on one device
  stays valid on another until the plugin reloads there, and that device's next save can
  bring the record back. Revoke on each device, or let the 30-day expiry close it.
