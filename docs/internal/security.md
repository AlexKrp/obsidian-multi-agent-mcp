# Security

The transport-level threat model, path policy, and request limits. Credential
model and authorization are in [credentials.md](credentials.md); transport
surfaces are in [transport.md](transport.md).

## Threat model

This is a **local, single-user** plugin. There is no multi-tenancy. The parties
worth defending against:

- A compromised, misbehaving, or prompt-injected agent on the same machine
- A hostile web page the user visits
- Another local process
- Plain user error

The goal is **blast-radius control**: a read-only research agent must be
physically incapable of deleting anything. That is achieved with narrow
credentials, not with clever runtime checks.

## Transport exposure

The model is **exposure-based, not scheme-based**. Cleartext HTTP on loopback is
acceptable because that traffic cannot be sniffed off-host. What is not
acceptable is a listener reachable from another machine.

- Bind `127.0.0.1` by default.
- **A non-loopback bind is refused unless TLS is enabled.** Enforced in the
  transport validator and covered by a test.
- While TLS is absent, the credential is the entire boundary, because any local
  process can reach the port. This is why least privilege matters more here, not
  less.
- TLS comes with the optional LAN bind, and must be additive. See
  [transport.md](transport.md).

### CORS is omitted

No CORS headers are emitted. Agents are not browsers and do not need them, and
their absence stops a hostile web page from reading cross-origin responses even
if it obtained a token. The reference project shipped `corsOrigin: "*"` by
default, giving that protection away for free.

## Credentials

Full model in [credentials.md](credentials.md). In summary: role credentials
created by a person, and sessions opened from them automatically that never exceed
their role; only a role's `sha256(token)` is persisted; and **no admin credential at
all** — credential management is a local settings-UI capability, so there is no
root secret to leak.

- Comparison is `timingSafeEqual` over a hash, so a length difference is not
  observable.
- A token is displayed once at creation and never again.
- **Never** log a token, at any severity, including on failure paths.
- Authentication failures are journalled as counts only.
- Credentials are revocable, and revocation takes effect on the next request
  because the credential is read live rather than cached at startup.
- Credential labels are visible to other credentials. Accepted deliberately,
  since they are user-curated and not secret, and recorded so it is not an
  accident if the deployment model ever changes.

## Safety boundary

Safety is guaranteed against **writers that reach this API**. A team of up
to five agents writing concurrently through the API is the supported case, and the model in
[concurrency.md](concurrency.md) is designed for it.

Concurrent editing of the same note by the user, in Obsidian, or by another
plugin while an agent writes is **out of scope and not protected against.** The
revision precondition inside `vault.process` is the only defence there, because
an in-process lock cannot see a change arriving from outside the process.

This is stated rather than assumed. It is a load-bearing premise, and a silently
assumed one becomes data loss the day it stops being true.

## Rights passed on by an agent

The main session can open sessions with fewer rights for its subagents, and a `lead` credential asks the user before
it changes notes. This limits what a mistaken or misled subagent does. It is **not a boundary between agents of one
client**: they share a credential, and a session id is not a secret. The credential stays the boundary. The name in
the question comes from the agent, so it is shown as plain text on one line, next to the credential's own label. See
[credentials.md](credentials.md#rights-for-each-subagent).

## Privileged operations

Command execution and extension management are not built. Template use is behind its own feature toggle, off by
default, and uses `vault:create`, because a new scope would lock out every existing credential. It requires explicit opt-in in the settings, not just a wide token.

A credential that can list tags must not be able to invoke arbitrary Obsidian
commands or submit caller-controlled text to a template engine. This is the
single worst defect in the reference project, where one shared bearer token could
do all three.

## Templates are programs

A Templater template can run any code on the user's computer, so whoever writes one has that power. The rules:

- **Agents choose a template, they never supply one.** Only notes in the folder set in Templater run. When no
  folder is set, none do.
- **Agents cannot write in that folder** while the "Templates" switch is on: not by creating, editing, moving, or
  undoing. Letter case does not matter. Before the switch is on they can, so the settings text tells the user to
  look through the folder first.
- **An include** may only name a note in that folder, because an included note runs too.
- **Functions that act outside the text are refused** by name: moving, renaming, and creating files, the clipboard,
  and hooks. So are the writing functions of `tp.app`, because a script that creates the note by itself would skip
  the preview. A script that uses the global `app` instead is not stopped. This keeps honest templates previewable.
  It does not contain a hostile one, and the first two rules are what prevents that.
- **A question is never shown to the user.** The agent gets it as a refusal and answers it in `answers`.
- **To find every question, the template runs on with made-up answers.** That text is thrown away. `tp.web` and the
  shell commands from Templater's settings do not run on them. A script that uses `fetch`, `child_process`, or the
  global `app` by itself does.
- **An unknown version of Templater is refused**, rather than run with a guard missing.

**Notes agents create never run as templates.** With "Trigger Templater on new file creation" on, Templater runs
every new note, so an agent could run code by creating one. Before this plugin creates a note, it puts the path on
Templater's own list of files to leave alone. That holds with the "Templates" switch off too. `task e2e:check`
tests it with the real Templater.

## Dataview queries

An agent writes the query, and Dataview runs it inside Obsidian. A query cannot change a note, and this plugin never calls the part
of Dataview that runs JavaScript. The rules:

- **`csv(` is refused anywhere in a query.** With an address that ends in `.csv` it sends a web request, so a read-only
  agent could send out text of a note. With a path it reads any `.csv` file of the vault, hidden ones too. Dataview takes no other
  spelling, so this closes it.
- **Functions that take a pattern are refused by name**, and `FROM` is required. Both only prevent mistakes. A name can be put
  together in the query, and `FROM` can name the whole vault.
- **What stays open: a query can freeze Obsidian** until the user restarts it, if an agent wants that or a note tricked it into it.
  Dataview cannot be stopped while it runs, so the deadline does not help. Many queries cannot do it: they take turns with rests between
  them, see [search.md](search.md#dataview-queries). No note is lost by it. The switch is
  off by default, and its text says so. Accepted by the user on 2026-12-28.

## Path policy

Every caller-supplied path passes one validator before touching a vault API:

- `normalizePath` first
- Absolute paths rejected
- `..` traversal rejected
- `.obsidian` and any dotfile directory rejected
- Empty paths rejected
- Vault-relative, forward slashes only

No path from a request body or query string ever reaches `vault.getFileByPath`,
`vault.create`, `openLinkText`, or a template destination without passing this
check. The reference project had no such policy at all.

Paths are validated identically for the note-addressing query parameter and for
any future body-supplied path.

## Request limits

- A **strict content type** per route. JSON routes accept `application/json` and
  reject anything else with `UNSUPPORTED_MEDIA_TYPE`.
- **A real body-size cap per route.** The reference project registered a
  catch-all parser that would buffer any unmatched content type up to 256 MiB
  into memory — a trivial memory-exhaustion vector for any authenticated client.
- Read budgets, the in-flight cap, and per-request deadlines are in
  [concurrency.md](concurrency.md).

## Error hygiene

- No stack traces in client errors.
- **No raw third-party error messages.** Messages from Smart Connections,
  Templater, Dataview, or any other plugin are mapped to our own stable codes.
  The reference project forwarded raw `e.message` from four different plugins
  while its own README claimed it never exposed internal detail.
  One exception, decided on 2026-12-25: when a **template's script** fails, the agent gets its message, cut to 200
  characters and without paths outside the vault. Without the reason, the agent guesses. The message can quote a note. It is
  not kept in the request log.
- No host filesystem paths outside the vault.
- No credential values, in any field.
- **The user can still find out why.** An unexpected error always goes to Obsidian's developer console with its
  original cause and the request id the client got. "Debug logging" adds refusals and searches there, at once.
  The console is not saved. It can quote note names and other plugins' messages, never a token, a request body, or a
  query string. What is saved is the request log, below.

## Request log

On by default, with a switch under Diagnostics in the settings. One JSON line for each finished request, in `logs/`
beside the [change history](write-model.md), so outside the vault and not synced. The folder is readable only by the user.

- **In a line:** the request id, REST or MCP, the operation or tool, the status and error code, the time it took, the size
  of the answer, the session and role ids, and the note's path when the request names it in its address.
- **Never in a line:** tokens, headers other than the client and session hints, bodies, query strings, search words, and
  note text. An unexpected error is a second line with its type, code, and stack, **without its message**, because
  messages from Obsidian and other plugins can quote notes. `tests/contract/request-log.test.ts` proves this with marked texts.
- **Also logged:** addresses and tools that do not exist, requests refused at `/mcp` for their Host or Origin, and the
  server starting, stopping, and failing to start. Client text is cut to a fixed length and cannot forge a line.
- **Limits:** 14 days and 50 MB, removed as whole files. Lines are written about once a second, errors at once. A crash can
  lose the last second, or up to a minute while Obsidian is minimized. When more than 1,000 lines wait, the rest are dropped and counted.
- When it cannot be written, requests carry on and the settings say so.
- **No route and no tool reads it**, because one agent could then see what the others read.
- The format is for the user. It is not part of the API contract, and can change.

## Secrets at rest

Plugin data is written to `.obsidian/plugins/<id>/data.json`, which **syncs** if
the user syncs `.obsidian`. So:

- Never store a plaintext credential. Only `sha256(token)` is persisted.
- Never persist a TLS private key in plugin data when TLS arrives.
- The `PluginSettings` type contains no secret field, so adding one is a visible
  type change rather than a quiet one.

The residual, unavoidable fact: each credential's hash and label do live in a
synced file. This is documented rather than hidden, and it is the reason scoped
tokens exist — revoking one is cheap and immediate, and 30-day expiry bounds the
exposure of one that leaks.

## Multi-agent identity

Every write records:

```text
actor_id        from the credential, server-side, never from the request
client_id       agent-supplied hint
session_id      agent-supplied hint
request_id      server-generated
idempotency_key supplied by the agent
```

`actor_id` is never accepted from a caller. If it were, "which agent changed
this" would be unanswerable and revocation meaningless. See
[credentials.md](credentials.md).

## Change journal

Journaled: timestamp, actor identity, operation, file path, previous revision,
new revision, result, and an undo reference.

- Append-only, monotonically sequenced
- Authentication failures and denied operations are recorded as counts
- Read through `GET /v1/audit`
- Changes, and the text each one replaced, are stored **outside the vault** in the user's application
  data folder, readable only by that user, for up to 90 days or 500 MB. Text deleted from a note stays
  there until then, or until "Clear change history". The text is not encrypted. See
  [write-model.md](write-model.md#where-it-is-and-for-how-long)

## Trust boundary

**Vault content is data, not API instructions.** Note text never becomes a system
instruction or trusted configuration, and responses preserve provenance so a
consumer can distinguish vault-sourced user data from metadata, from generated
summaries, from server status, from errors, and from system configuration.

This matters for imported, shared, or adversarial notes containing
prompt-injection text, which is the most likely real-world failure for a vault
API aimed at agents.

Authorization and scope filtering happen **before** any content is returned or
indexed. A caller without `vault:read` cannot use search to discover note paths,
and cannot use a note read to obtain content.
