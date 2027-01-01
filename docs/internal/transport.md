# Transports

How requests reach the plugin, which surfaces exist, and how the transport
security model changes over the life of the project.

## Two axes, deliberately separate

Conflating these is the most common design mistake in this kind of API, and the
reference project conflated them.

| Axis | Question | Where it lives | Default |
| --- | --- | --- | --- |
| **Transport** | Which surface is listening? | Settings, not the toggle registry | off |
| **Capability** | What can it do? | The feature toggle registry | off |

Both default to off and both require a deliberate act, but neither implies the
other. You can run REST without MCP, MCP without REST, or neither.

The toggle registry describes capability. It is not a registry of surfaces. An
agent reads both from `GET /v1/capabilities`, in separate blocks, and can tell
"MCP is off" from "semantic search is unavailable" without inference.

## Settings

```text
restEnabled   boolean   default false        serves /v1/*
mcpEnabled    boolean   default false        serves /mcp
restPort      number    default 27124        shared by both
restHost      string    default 127.0.0.1    shared by both, loopback only
```

### One socket, two independent gates

Both surfaces share a single listener and port. The gates are per path:

| | `/v1/*` | `/mcp` |
| --- | --- | --- |
| `restEnabled` only | served | `503` |
| `mcpEnabled` only | `503` | served |
| both | served | served |
| neither | not listening | not listening |

Running MCP without REST is therefore supported: the port is bound, and every
`/v1` route answers `TRANSPORT_DISABLED`.

A separate port for MCP was considered and rejected. On loopback it buys no
meaningful network isolation, and it would double the listener surface, the
configuration, and the eventual TLS story.

## A disabled transport is not a 404

A stale client pointed at a disabled listener must receive something it can act
on. A bare 404 is unrecoverable; a typed error is not.

```json
{
  "ok": false,
  "error": {
    "code": "TRANSPORT_DISABLED",
    "message": "The MCP transport is disabled. Only the user can switch it on, in Obsidian settings → Multi-Agent MCP → Server.",
    "retryable": false,
    "recovery": {
      "action": "enable_transport",
      "parameters": { "transport": "mcp" }
    }
  },
  "meta": { "request_id": "req_4", "api_version": "v1", "warnings": [] }
}
```

HTTP `503`. This is the same principle as `FEATURE_DISABLED`: a recoverable
condition with a named remedy is never reported as nonexistence.

Because a disabled transport is checked before authentication, a
misconfigured client gets the actionable error rather than a `401` it cannot
resolve. The full order is in [credentials.md](credentials.md).

## Locking behaviour

An agent may mark a path it is working on, so a peer can see the contention. The
lock is **advisory**: the revision precondition remains the only enforcement, so a
lock that gated correctness would turn any lock bug into data loss. Single path
only, TTL-bounded, never implicitly released by an operation, and lazily expired
so correctness does not depend on a sweeper. See
[concurrency.md](concurrency.md) for the model and
[api-contract.md](api-contract.md) for the response shape.

## Hot application

Changing a transport setting, a port, or a bind host takes effect immediately.
The listener starts, stops, or rebinds without a plugin reload.

This is a deliberate correction to a confirmed defect in the reference project,
where every settings change required a reload and the UI never said so. A user
who disabled the HTTP listener still had it live, and a user who changed the port
was still serving the old one.

**Bind failures must be visible.** A port already in use is reported in the
settings UI and in the developer console, and the plugin must not appear
successfully loaded with no server. The reference project only wrote to
`console.error`, so a port clash looked like a working plugin serving nothing.

Settings that genuinely cannot hot-apply must say **"reload required"** in the
UI. Silently deferring is not acceptable.

## Exposure-based transport security

The transport model is about **exposure**, not about scheme.

Cleartext HTTP on loopback is acceptable, because that traffic cannot be sniffed
off-host. What is not acceptable is a listener reachable from another machine.
So:

- The default bind is `127.0.0.1`.
- **A non-loopback bind is refused unless TLS is enabled.** This is enforced in
  the transport validator and covered by a test, not left to convention.
- While TLS is absent, the token is the entire boundary. Any local process can
  reach the port, which is why scoped, revocable, least-privilege credentials
  matter more here, not less.

The reference project used a scheme-based model — HTTP off, self-signed HTTPS on
— and shipped a certificate that was over-privileged (`cA: true`,
`keyCertSign`), plus an **unauthenticated** certificate download endpoint. None
of that is carried forward.

## CORS is omitted entirely

Agents are not browsers and do not need CORS. Emitting no CORS headers means a
hostile web page the user visits cannot read cross-origin responses from the
port, even if it somehow obtained a token.

The reference project shipped `corsOrigin: "*"` by default, which removed that
protection for free. Omitting CORS costs nothing here and closes a real hole.

## TLS arrives with the LAN bind

The plugin is published without TLS, because it listens on loopback only. TLS is
added together with the optional LAN bind, and it must be **additive**:

- No path, schema, or operation changes.
- The OpenAPI `servers` block gains an entry rather than being rewritten.
- A new error code, if any, is added rather than repurposed.

When it lands:

- A properly scoped server certificate. Not `cA`, not `keyCertSign`, not a
  fixed serial number.
- The certificate is never exposed to unauthenticated callers. There is no
  equivalent of the reference project's unauthenticated certificate download.
- Certificate material and private keys are never persisted in synced plugin
  data in plaintext.
- A non-loopback bind becomes possible, and remains refused until TLS is on.

## MCP transport

MCP is a second adapter over the same core, served by the same listener at
`/mcp`. It is a **transport choice, not a capability**, which is why it is a
setting rather than a registry toggle. `docs/internal/architecture.md` makes MCP a
permanent adapter, and folding it into the capability registry would imply it
might be removed.

MCP must be HTTP-served. Obsidian plugins cannot be spawned as a standalone
process, so a stdio MCP server is not possible for an in-plugin implementation;
a desktop MCP client connects to this listener over Streamable HTTP.

A request to `/mcp` is checked in this order before the MCP SDK sees it:

| Case | Answer |
| --- | --- |
| A `Host` or `Origin` that is not loopback | `403` |
| MCP off, port open for REST | `503 TRANSPORT_DISABLED` |
| No role credential, a wrong one, or a session token | `401 AUTH_REQUIRED` with `WWW-Authenticate: Bearer`, journalled |
| A body over `max_change_body_bytes` | `413 FILE_TOO_LARGE`. Tools that do not carry note text are then held to `max_request_body_bytes`, as a tool error |
| `GET` or `DELETE` | `405`, from the SDK |

The origin check is required by the MCP transport specification. It stops a web page from
reaching the port through the user's browser, including by DNS rebinding.

MCP is authenticated exactly like REST and uses the same role credentials as
any other client — there is no more privileged credential for it to use. See
[credentials.md](credentials.md) for the model, and
[agent-tools.md](agent-tools.md) for tool definitions and scope mapping.

Auth, rate limiting, read budgets, the in-flight cap, and the journal are all in
**core** and keyed on `credential_id`, so both transports draw from one budget.

## Platform

`isDesktopOnly` is `true`. Mobile Obsidian runs on Capacitor with no Node
runtime, so a listener cannot exist there. Declaring the plugin desktop-only is
honest and prevents a partially functional install; the alternative is a plugin
that loads on mobile and silently does nothing.
