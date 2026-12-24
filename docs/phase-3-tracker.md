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
| P3-7 | `task e2e:load` opens real sessions; run it in real Obsidian | `task e2e:load -- --agents 5` | written, not run |
| P3-8 | Record the outcome, close the phase | Exit check below | open |

**Exit check:** two sessions from one role credential appear separately, each with its own
limits. A `reader` is refused every write scope. Revoking the role ends both on their next
request.

The contract tests prove all three on the real app and the real limiter. P3-7 proves the
first in real Obsidian.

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
