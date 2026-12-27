# Audit — the Hono HTTP adapter

An audit of `src/adapters/http/` against the two Hono skills (`.agent/skills/hono/SKILL.md`,
`.agent/skills/hono-jsx/SKILL.md`), Hono 4.13.12's actual source, and the architecture
invariants `AGENTS.md` states.

The companion audit, against the Obsidian TypeScript API, is `docs/internal/audit-obsidian-api.md`.

## Scope and method

| | |
|---|---|
| Commit | `823b7dd`, working tree clean except two untracked skill directories |
| Audited | all 26 files under `src/adapters/http/`, plus its composition in `src/main.ts` |
| Framework | `hono@4.13.12`, `@hono/zod-openapi@1.6.3`, `@hono/node-server@2.1.3` |
| Method | every framework claim in the code checked against `node_modules/hono/dist/*.js` and by executing probe apps, not by reading the comment |
| Not audited | `src/core/`, `src/integrations/`, `src/contract/`, `src/main.ts` beyond the composition seam, and any Obsidian API correctness (that is the other audit) |

**Severity.** `BLOCKER` ships broken or violates a stated security default. `HIGH` incorrect
at runtime or violates a stated invariant. `MEDIUM` correct today, fragile, or an internal
tightening issue. `LOW` clarity or a stale reference. `INFO` a verification note.

**A note on method.** `AGENTS.md` warns specifically that a comment's scope is narrower than
its position, and that reasoning from a comment to a conclusion about the file is the failure
mode this repository is organised against. This audit treated every in-code claim about Hono
as a hypothesis and checked it against `node_modules/hono/dist/`. Several held; two did not,
and they are recorded below as findings rather than as disagreements with the author.

---

## Verdict

| Area | Severity | Summary |
|---|---|---|
| Request-body guard | HIGH | Runs ahead of the check chain; a disabled transport and an unknown path both return 413/400 instead of 503/404. Unauthenticated body parsing arrives with Phase 3. |
| Concurrency on read routes | HIGH | Five vault-touching routes take no admission. `GET /v1/note` deep-copies and freezes the whole link graph per request, unmetered. |
| Error boundary | MEDIUM | Correct and well-isolated. `compose()` behaviour matches the code's claim, verified at source level. |
| Framework claims in comments | LOW | Two of six framework claims are inaccurate about mechanism. Conclusions survive; the reasoning does not. |
| Listener / transport | MEDIUM | Sound. `exposurePermitted` has no seam for the TLS checks Phase 6 will need. |
| Response headers | MEDIUM | No `Cache-Control` on any response, including ones carrying vault content. |
| Correlation ids | MEDIUM | `main.ts` composes `Math.random()` where the adapter documents `crypto.randomUUID()`. |
| Contract generation | verified | `ALL`-entry exemption is correctly scoped; `onError`/`notFound` never enter the route table. |
| Error hygiene | verified | No path from a non-`ApiError` to `error.message`; asserted by `tests/unit/errors.test.ts`. |
| `hono-jsx` | N/A | No JSX, no `c.render()`, no `jsxImportSource`. The skill does not apply to this surface. |

**One BLOCKER: none.** Nothing found ships broken or leaks vault content to an unintended
party. The two HIGH findings are ordering and metering — both are real and both become worse
the moment Phase 3 lands, which is why they lead.

---

## Findings

### HTTP-001 · HIGH · The body guard runs before the check chain

`src/adapters/http/app.ts:504` registers `app.use('*', guardRequestBody)`. The chain is
attached per route (`src/adapters/http/routes/mount.ts:159`), so Hono dispatches the guard
first. Transport, authentication, feature and scope all run *after* the body has been read,
decoded and `JSON.parse`d.

Measured against the real `createApp`:

```
POST /v1/search/text, 20 KiB body, transport DISABLED  -> 413 FILE_TOO_LARGE   (expected 503)
POST /v1/search/text, malformed body, transport OFF    -> 400 INVALID_ARGUMENT (expected 503)
POST /unknown, 20 KiB body, transport ON              -> 413 FILE_TOO_LARGE   (expected 404)
```

This contradicts the check order that `src/adapters/http/middleware.ts:6` calls "the
contract" and that `docs/internal/credentials.md` fixes: *"Transport first, so a stale client pointed
at a disabled listener is told the listener is off instead of being handed a 401 it has no
way to resolve."* Today the listener is told it is off — after the body has been buffered and
parsed.

Phase 1 is anonymous, so nothing is exploitable now. Phase 3 replaces `anonymousAuthenticator`
with a real credential store, and at that point an unauthenticated caller reaches a 16 KiB
buffer plus a full `JSON.parse` per request with no rate limit in front of it, against an
event loop that is the user's editor. That is the amplification `docs/internal/concurrency.md` calls
"the anti-freeze guarantee", and the cap that is supposed to provide it is upstream of the
first check.

**Fix.** Make the body guard part of the per-route middleware, after `chain.run()`. The guard
is already written as a plain `(c, next)` middleware and `guardFor` already composes a chain
of one; composing the guard *behind* the chain is a change to `guardFor` and one line in
`app.ts`. The 16 KiB cap then applies only to callers that have already passed transport and
auth, which is what the header comment in `body.ts` already assumes.

---

### HTTP-002 · HIGH · No admission on the five note-read routes

`admitSearch` is called from `routes/search.ts:349` and `routes/context.ts:384`. It is called
from nowhere else. `GET /v1/note`, `/v1/note/structure`, `/v1/note/properties`,
`/v1/note/links` and `/v1/revision` take no in-flight slot, charge no read budget, and never
read `caller.deadlineAtMs`.

The consequence is larger than "a missing 429". `linkCountsFor`
(`src/adapters/http/routes/note-read.ts:886`) calls `ports.structure.linkSnapshot()`, and the
Obsidian implementation is:

```ts
// src/integrations/obsidian-vault.ts:337
return Promise.resolve(linkSnapshot(metadataCache.resolvedLinks, metadataCache.unresolvedLinks));
```

`linkSnapshot` deep-copies and `Object.freeze`s **every row of the whole-vault link graph**
(`src/core/vault/ports.ts:240`). So `GET /v1/note` — a route whose own contract description
says it exists so an agent needs "one call" for a single note — performs an O(vault links)
deep copy and freeze on every request, synchronously, on the editor's one event loop, with no
cap, no bucket, and no yield.

Under the swarm AGENTS.md calls the supported case — ten agents reading concurrently — this
is the freeze. `note.ts:65` is honest about the absence of a 429 ("nothing here meters file
reads yet"), which is why this is a finding about what ships rather than about a false claim.
The honesty is real; the gap is against `docs/internal/concurrency.md`, which puts the global bucket
at 10,000 reads precisely because the alternative is a stalled editor.

**Fix.** Add `admitRead` to `search-runtime.ts` (or generalise `SearchAdmission` into a
`ReadAdmission` both take), and call it in the five read routes with `expectedCost: 1`. The
release belongs in a `finally`, as it already does in `search.ts:545` and `context.ts:406`.
Then add the `429` to those routes' `responses` — currently absent, so the document would
still understate the failure surface.

---

### HTTP-003 · MEDIUM · `request_deadline_ms` is published and unreachable

`CheckRequirement.deadlineMs` is declared at `middleware.ts:283` and read at `:690`. No
registration sets it: `grep -rn deadlineMs src/adapters/` returns only those two lines. So
`clampDeadlineMs`, `REQUEST_DEADLINE_MS_CEILING` and the `deadlineAtMs` a route publishes all
resolve through the default branch, and `GET /v1/capabilities` advertises a `ceiling: 30000`
that no caller can approach.

This is not a broken contract — the ceiling is still the clamp that bounds internal work —
but a published `default`/`ceiling` pair whose ceiling is unreachable is a knob that teaches
an agent to tune something that does nothing. Either expose `?request_deadline_ms=` on the
scan routes and pass it through, or state in `docs/internal/concurrency.md` that the pair is an
internal clamp rather than a caller knob.

---

### HTTP-004 · MEDIUM · `Math.random()` correlation ids in the composition

`src/main.ts:323`:

```ts
newRequestId: () => `req_${Math.random().toString(36).slice(2, 10)}`,
```

`src/adapters/http/middleware.ts:250` composes the opposite and explains why:

```ts
newRequestId: () => `req_${crypto.randomUUID()}`,
// "a hand-rolled counter would be guessable"
```

The adapter's default is right and the composition overrides it with the weaker value. About
41 bits from a non-CSPRNG. It is not a secret today — the id is echoed in every response — so
this is not an exploitable leak. It is a divergence between a documented default and what
ships, and the id is already persisted as `detail.request_id` in the journal
(`routes/mount.ts:172`), so anything later keyed on it — idempotency, audit lookup, cursor
correlation — inherits the guessability.

**Fix.** Use `crypto.randomUUID()` in `main.ts` too, or drop the override and let
`systemEnvironment` apply. The override exists only to change nothing.

---

### HTTP-005 · MEDIUM · No `Cache-Control` on any response

`grep -rni "cache-control" src/` returns nothing. The only header on a success is
`content-type`; on a failure it is `content-type`, and conditionally `retry-after-ms` and
`www-authenticate`.

Every `GET /v1/note` body is vault content. `docs/internal/security.md` models the token as the entire
boundary on loopback, and nothing here instructs any HTTP cache, client library, or the OS to
keep a copy of that content out of its store. `Cache-Control: no-store` on both the success
and `errorResponse` paths is one line each and closes it. `X-Content-Type-Options: nosniff`
is worth adding at the same time; it is free given the fixed media type.

---

### HTTP-006 · MEDIUM · `exposurePermitted` has no seam for the checks TLS will need

`src/adapters/http/transport.ts:330`:

```ts
export function exposurePermitted(tls: TlsAvailability): boolean {
	return tls.enabled;
}
```

The module header is confident this is sufficient: *"when it lands it flips without this
module being restructured."* The predicate is the whole gate, and it admits a non-loopback
bind on a single boolean with nothing else consulted. AGENTS.md requires a properly scoped
server certificate, never exposed to unauthenticated callers, and the reference audit records
a certificate issued with `cA: true`, `keyCertSign`, and a fixed serial. There is no place in
this predicate for any of that to be checked, so Phase 6 will have to widen it — which is a
restructure of exactly the function that claims it will not need one.

This is not a defect today. It is a seam that closes the wrong way: the load-bearing decision
is one boolean with no room to grow, and the tests that pin it will have to be rewritten
rather than extended.

---

### HTTP-007 · MEDIUM · `MAX_REQUEST_BODY_BYTES` does not describe the bytes downstream

`body.ts:191` returns a `string`, and `body.ts:177` re-wraps with it:

```ts
c.req.raw = new Request(request, { body: bytes, duplex: 'half' } as RequestInit);
```

Three consequences, all measured:

1. **The re-encoded body can be larger than the capped one.** Invalid UTF-8 becomes U+FFFD,
   which is three bytes. A 6-byte body containing `0xff 0xfe` is capped as 6 bytes and
   arrives at the validator as 10. The cap is on wire bytes; the validator sees more. Bounded
   at 3× 16 KiB, so not exploitable — but the published number is not the enforced one.
2. **A stale `content-length` is carried across.** `new Request(request, …)` copies the
   original headers, so `content-length: 6` survives onto a 10-byte body. Node does not
   enforce it on read (verified), but the header now lies.
3. **Invalid UTF-8 is silently accepted rather than refused.** `JSON.parse` on the decoded
   string succeeds with replacement characters inside a string literal, so a body that is not
   valid UTF-8 is answered `200` instead of `400`. For a JSON API the correct answer is
   `400 INVALID_ARGUMENT`, and the file already has that error.

**Fix.** Return `Uint8Array` from `readBounded` rather than a string, hand the bytes to the
validator as bytes, and decode once inside the JSON parse. That makes the cap describe the
bytes, drops the re-encode, and lets the malformed check see the real encoding.

---

### HTTP-008 · MEDIUM · The one file bounding every request body has no unit test

There is no `tests/unit/body.test.ts`. `body.ts` is covered by three assertions in
`tests/contract/search.test.ts` and one in `tests/contract/context.test.ts`, all of which send
an oversized or wrong-typed body to a *known* route and check the status.

Untested, and each is a property `AGENTS.md` names as load-bearing:

- that the cap is applied before the per-route validator, not after;
- that `Content-Length` is not trusted — the specific defect `body.ts`'s own header says it
  exists to avoid, and the one the reference project shipped;
- that the reader is cancelled on refusal;
- that the multi-byte character split across a chunk boundary survives (HTTP-001's ordering
  means this runs before any auth, so it is the first thing an attacker-shaped request meets);
- the interaction with the not-found path that HTTP-001 shows is wrong.

`app.ts` is also untested at unit level: `createApp`, `errorHandlerFor`,
`notFoundHandlerFor`, `validationHookFor` and `servedTransports` are exercised only
indirectly. `served-transports.test.ts` is the exception and is good.

---

### HTTP-009 · LOW · `maxItemsQueryField` does not exist

`src/adapters/http/routes/note-read.ts:123` points the reader at "`maxItemsQueryField` below
for the one parameter that is *not* a twin of anything in that module." The export three
lines below is `maxResultsQueryField`, and `maxItemsQueryField` appears nowhere in `src/` or
`tests/`. A reader following the pointer finds nothing.

---

### HTTP-010 · LOW · Two framework claims are right about the conclusion and wrong about the mechanism

Neither causes a defect. Both are the failure mode `AGENTS.md` warns about, in the one place
the repository most needs the comments to be exactly right, because they are what stops a
future reader from "simplifying" the code back into a bug.

**`body.ts:26-36`** quotes Hono's `bodyLimit` correctly and concludes it cannot be used
because a client that understates `Content-Length` "passes the check and the body is then
buffered unbounded". Reading `node_modules/hono/dist/middleware/body-limit/index.js`, the
fast path is `return … ? onError(c) : next()` — it reads nothing at all and hands the body
straight on. `bodyLimit` is not what buffers; the downstream parser is. The limit is still
bypassable, so the conclusion holds, but the sentence attributes the buffering to the wrong
component and would mislead anyone reasoning about *how far* the bypass reaches.

**`body.ts:22`** says a content-type check in a handler "never runs at all" and "it surfaced
as a 500 on every malformed request." Verified accurate for the status. The current
`malformedJson` refusal is `INVALID_ARGUMENT` / 400 and is reachable before any handler, so
the paragraph describes the pre-fix state correctly and reads today as a present-tense claim.

---

### HTTP-011 · INFO · Two inefficiencies in the body guard

Both deliberate, both recorded so a future reader does not "optimise" them wrongly.

- `JSON.parse(bytes)` at `body.ts:169` **discards its result**. `@hono/zod-openapi` parses
  the same body again inside the route. The header explains why the pre-check must exist —
  the framework's own rejection escapes as `INTERNAL_ERROR` — but it does not follow that the
  value is then thrown away. On a 16 KiB body that is one wasted full parse per request.
- `readBounded` measures `value.byteLength` (raw bytes) while also decoding to a string and
  re-encoding later, so the body is decoded once, re-encoded once, and parsed twice. Returning
  bytes would collapse all three (see HTTP-007).

---

## Verified correct

Each item was checked against Hono's source or by executing a probe, not by reading the
code's own comment.

**The `compose()` claim is correct.** `middleware.ts:725` states that Hono wraps every
handler in its own `try`/`catch` routing to `onError`, so a handler's throw never reaches an
outer middleware's `catch`. `node_modules/hono/dist/compose.js` matches the quoted source
exactly. A probe confirms it: a middleware whose `try` wraps `await next()` does **not** see
a downstream handler's throw, and `onError` receives it. `AGENTS.md` records that this
comment's scope was once read too widely and that this paragraph exists because of it. The
paragraph is accurate and the clarification is warranted.

**`reportHandlerFailure` genuinely reaches `onError`.** Probed in both dispatch paths — the
composed path and Hono's single-match fast path at `hono-base.js:271` — and
`context.get('reportHandlerFailure')` is a function in the error handler in both. The
`WeakMap<Request, RequestBegun>` idempotence claim holds, and replacing `c.req.raw` in
`body.ts` does not desynchronise it: the guard runs before the chain middleware, so both
`begin` calls key on the same post-replacement object and one `meta.request_id` is produced.

**`bodyLimit` does trust `Content-Length`.** The quoted source is accurate. See HTTP-010 for
the one sentence that overreaches.

**`onError` and `notFound` never enter the route table.** Both are `#private` instance
fields on `Hono` (`hono-base.js:172`, `:85`), so the `ALL`-exemption in
`src/contract/audit.ts:337` is correctly scoped and cannot hide an undocumented operation.

**The error boundary holds.** `errorResponse` is the only function in `errors.ts` that
builds a `Response`, `reduceToApiError` replaces any non-`ApiError` with one fixed message,
and `ErrorBody` declares no `details` and no stack. `tests/unit/errors.test.ts` asserts the
absence of a host path, third-party wording, and a stack in the serialised body. Probed
across 503, 500, 413 and 400: every one produced the same envelope with a populated
`meta.request_id`.

**`HTTP_STATUS_BY_CODE` is `Record<ErrorCode, number>`,** so a missing mapping is a typecheck
failure, and `statusForCode` throws rather than defaulting to 500.

**`jsonBody`'s literal media-type key is load-bearing,** and `schema.ts:191` is right about
why: `keyof Record<string, …>` is `string`, which collapses the typed-response union to
`never` and silently stops enforcing the handler's return type.

**The wildcard `app.use('*')` matches every method,** including `HEAD`, `OPTIONS`, and
unregistered paths. Verified. `HEAD` re-dispatches as `GET` and returns 200 with an empty
body; `OPTIONS` reaches the `OPERATION_NOT_FOUND` envelope, which is correct given the
deliberate absence of CORS.

**`resolveAppServices` reads nothing.** No clock, no toggle state, no method call on any
injected object. The claim that `createApp` has no installation-dependent input holds, which
is what keeps `api/openapi.json` byte-identical across machines.

**`readBounded` handles a multi-byte character split across chunks.** The `{ stream: true }`
decode plus the final flush round-trips a chunked body of CJK characters exactly (probed with
7-byte chunks over a 300-byte body).

**The listener's error handling is correct for the failure it names.** `server.listen()` does
not throw on `EADDRINUSE`; it emits `'error'` on `nextTick`. `listener.ts:330` attaches the
listener in the same tick `serve()` returns and never removes it, which is right: a `Server`
with no `'error'` listener throws when one is emitted, and that throw takes the editor down.

---

## Cannot verify without a running plugin

- **Real bind behaviour.** `serve` and `nodePortProbe` are injected and no test in this
  repository binds a socket, by design. A `PORT_IN_USE` race and the `exclusive: true` probe
  need a live listener to observe.
- **`settled()` under a probe that never settles.** `nodePortProbe.isTaken` resolves on
  `error` or on `close`, and Node always calls both. A pathological platform where neither
  fires would hang `validateBinding` — and therefore a settings save — indefinitely. Cheap to
  test with an injected probe; worth one assertion.
- **Ten concurrent agents.** Every finding above about the event loop is a static reading.
  The freeze magnitude in HTTP-002 is inferred from the algorithm, not measured against a
  real vault.
- **`c.req.valid('query')` coercion under an adversarial query string.** `z.coerce.number()`
  on `max_response_bytes` accepts `""` → `0`, which `.min(1)` then refuses; the refusal path is
  covered, the coercion edge is not.

## Suggested order

| # | Finding | Effort |
|---|---|---|
| 1 | HTTP-002 — admission on the read routes | M — one shared helper, five call sites, five `responses` entries |
| 2 | HTTP-001 — move the body guard behind the chain | S — `guardFor` composes it; delete one line in `app.ts` |
| 3 | HTTP-007 — return bytes from `readBounded` | S — localised, removes a re-encode and a stale header |
| 4 | HTTP-008 — unit tests for `body.ts` and `app.ts` | M |
| 5 | HTTP-005, HTTP-004 — `Cache-Control`, `crypto.randomUUID()` | XS |
| 6 | HTTP-003, HTTP-006, HTTP-009, HTTP-010, HTTP-011 | S each, doc or seam work |