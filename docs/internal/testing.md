# Testing

Every behaviour must be equivalent through HTTP and MCP. Both surfaces must
produce the same result paths, ordering, scores, filters, limits, truncation
behaviour, backend metadata, index status, and **error code strings**.

## Contract tests

The contract is the product, so it is tested as a first-class artifact rather
than inferred from implementation tests.

Verify for every route and tool:

- Method, path, and status codes
- Request schema validation, including rejection of malformed input
- Response shape against the generated schema
- Error codes and recovery hints
- Authentication requirement and scope enforcement
- Pagination, budgets, and truncation with `omitted` reasons
- The `truncated` declaration on every content-bearing response

A response schema that omits truncation metadata must fail to typecheck, so this
cannot be forgotten.

## Generated-document tests

`task contract:check` verifies five things, each reported under its own name:

- Every registered route has a schema. The app's own route table is compared with
  the document's operations, because a route added with `app.get` is served and
  invisible to every agent.
- The generated document matches the checked-in `api/openapi.json`, byte for byte.
- **No breaking change against the committed baseline**: a removed path, an added
  required field, or a removed response field fails the gate, each reported as
  itself rather than as "the contract changed".
- Every error code a schema declares as a `code` enum exists in `src/types.ts`.
- Every scope a route declares in its `x-scopes` extension, and every scope the
  toggle registry declares, exists in the canonical list in
  `src/core/auth/scopes.ts`.

The baseline is the document committed at `HEAD`, so there is no extra baseline
file to maintain.

### The version-change escape hatch

When the generated document's `info.version` differs from the baseline's, the
breaking-change comparison is **skipped** and the skip is announced with both
versions named. It is a designed hatch, not a bypass: a move to a new version
namespace is exactly when the old paths must still be served under the new one,
and a gate that reported "every path removed" forever would leave disabling it as
the only way forward. The hatch needs positive evidence — a baseline that recorded
no version does not open it.

### Why scopes are not validated against the toggle registry

The canonical list is a module of its own, and the registry is validated as a
*subset* of it. The core routes are not features, so they need scopes no toggle
declares, and the documented list is deliberately wider than the registry because
the features that will use the rest of it have not shipped. See
[credentials.md](credentials.md), "Scopes".

## Mock harness

Route and tool tests run against a mock `App`. **The harness must be imported by
at least one test**, enforced by `task contract:lint`.

The reference project shipped a complete, working mock `App` that no test ever
imported, while every route went untested. A harness nobody uses is worse than
none, because it reads as coverage.

## Read-path scenarios

1. Empty vault
2. Large vault, within and beyond `max_files`
3. A query matching nothing
4. Path-prefix, tag, and property filters narrowing candidates
5. A filter matching a file whose properties changed very recently — the declared
   pre-filter staleness
6. Deadline reached mid-scan, with omissions named
7. File-read budget exhausted mid-scan, returning a partial result rather than an
   error
8. Budget exhausted at admission, returning `RATE_LIMITED` with `retry_after`
9. In-flight cap reached
10. Result cache hit, and invalidation after a vault change
11. Ten concurrent agents drawing on one global budget

## Snapshot and torn-read scenarios

- A file modified between the cache read and the content read
- Content and headings derived from one revision, asserted explicitly
- A cache miss returning null metadata, surfaced rather than swallowed

## Auth scenarios

- Missing, malformed, unknown, expired, and revoked credentials
- Insufficient scope returning `PERMISSION_DENIED` with a `mint_credential`
  recovery hint naming the missing scopes
- A disabled feature with a valid token returning `FEATURE_DISABLED`
- A disabled transport returning `TRANSPORT_DISABLED` **before** authentication
- Revocation taking effect on the next request
- `last_used_at` stamped on a role credential when it opens a session
- No credential value appearing in any log, at any severity
- Authentication failures journalled as counts

There is no admin-credential scenario, because there is no admin credential.

## Security scenarios

- Path traversal, absolute paths, and `.obsidian` access
- Oversized bodies and wrong content types
- A non-loopback bind refused while TLS is absent
- Cross-origin reads blocked, with no CORS headers emitted
- Third-party error messages never crossing the boundary

## Write scenarios

- Stale expected revision returning `REVISION_CONFLICT` with nothing written
- The precondition evaluated **inside** the `vault.process` callback, with no
  await between check and mutation
- **Verified empirically**: a throwing callback aborts the write, leaving content
  and `mtime` untouched, on 1.13.7, 1.15.1, and 1.16.2
- Two concurrent writes to the same file, one rejected
- Idempotency key replay returning the original result
- Concurrent requests with the **same** idempotency key serialised, not both applied
- A refusal or a failure leaving the key reusable
- Undo from the journal restoring the recorded revision, also after a restart
- A crash after every step of a change, and a journal cut off in the middle of a line
- All of it for every operation, with Windows line endings and a byte order mark
- Journal ordering preserved under concurrent writers

## Contention scenarios

- A write meeting a held lock returning `FILE_LOCKED` with full `meta.lock`
- `meta.lock` present on success as well as failure
- An expired lock treated as absent, with no dependency on the sweeper
- A lock ignored by a caller still blocked by the revision check, proving the
  lock is not the correctness mechanism
- Single-path only: no deadlock reachable, and no ordering rule required

## Integration tests

Use a disposable Obsidian vault. Cover plugin load, settings changes applying
without a reload, listener bind failure surfacing visibly, and each integration's
unavailable, not-ready, and available paths.

Never mutate the live vault during verification.

### The probe vault

The disposable vault is `../test-vault/`, permanently disposable and for tests
only. The live vault is `../vault/Obsidian/`, and **nothing in this repository may
read or write it** — not for a probe, not for a smoke test, not to check whether a
file exists. Vault content reaches this project only through Obsidian MCP tools,
and a probe is not an exception.

The plugin is installed there by symlink, so a rebuild is picked up without
reinstalling:

```text
test-vault/.obsidian/plugins/multi-agent-mcp/
  main.js       -> multi-agent-mcp/main.js
  manifest.json -> multi-agent-mcp/manifest.json
  styles.css    -> multi-agent-mcp/styles.css
```

It is a sibling of the repository and outside it, so `git add --all` cannot reach
it and probe artifacts cannot be staged by accident. That is a useful accident and
worth keeping: do not move the vault inside the repository.

Because the vault is permanently disposable, the cost of being wrong is "rebuild
it" rather than "restore a knowledge base". That is exactly why the destructive
probes belong there and nowhere else.

**A probe contract must refuse to run against the live vault.** The dangerous
moment is not deliberate — it is a third probe added carelessly, a rewritten path,
or a helper that defaults to the wrong sibling. Two of the required probes are
*write* probes: `vault.process` creates a file and attempts a mutation, and the
`normalizePath` check needs an NFD-named fixture on disk. Both are safe in a
disposable vault and unacceptable anywhere else. Being careful is not a control;
the check is.

Minimum guard, so an agent can be handed these probes safely:

- Refuse any target resolving under `vault/`.
- Require the vault directory name to contain `test`.
- Record the Obsidian version in the vault, because probe answers are
  version-dependent — the 1.13.5 NFD regression is a version-specific behaviour,
  and an answer with no recorded version is neither reproducible nor a floor.

Probes must be idempotent and self-cleaning, and a reset contract must restore the
vault to a known state so that "what did this leave behind" is answerable.

### The isolated harness

`scripts/e2e-*.sh` drives a **second Obsidian process** against a throwaway
`HOME` and `--user-data-dir`, so an integration run never touches the vault or the
configuration of an Obsidian the developer already has open. It exists because the
contract tests above run against a mock `App`, and a mock cannot catch a plugin
that Obsidian refuses to load, a feature toggle that does not hot-apply, or a
listener that fails to bind.

```shell
task e2e:reset     # restore the vault to its seeded state, record the version
task e2e:up        # build, install, launch, wait until the plugin is loaded
task e2e:status    # confirm which instance, which vault, and which build
task e2e:down      # stop only that instance
```

Drive the running instance through `scripts/e2e-cli.sh`, which forwards to
Obsidian's own CLI against the harness socket:

```shell
scripts/e2e-cli.sh dev:errors
scripts/e2e-cli.sh plugin:reload id=multi-agent-mcp
scripts/e2e-cli.sh eval code="app.vault.getFiles().length"
```

This harness is **opt-in and outside `task verify`**. It launches a GUI
application, so it cannot run headless or inside a commit hook. Its *policy* is
not exempt: `tests/unit/e2e-harness.test.ts` asserts the guard, the reset, and the
recorded environment on every `task test` run.

#### The answer check

```shell
task e2e:check
```

It asks about 300 questions with known answers, over MCP, in about a minute. 50 of them compare `read_note_links` with Obsidian's own index, for
each way to write a link. Run it before closing a phase and after an Obsidian update. The unit tests cannot
replace it: they run against a stand-in, so a wrong belief about Obsidian is wrong in both. That
is how tag filters missed every tag set in the properties. It needs the seed vault without `Load/`.

Semantic search, templates, and Dataview queries are asked about only when the real plugins are in the test vault. To install them,
put `main.js`, `manifest.json`, and `styles.css` from the latest GitHub release of each into
`../test-vault/.obsidian/plugins/<id>/`: `templater-obsidian` from `silentvoid13/Templater`,
`smart-connections` from `brianpetro/obsidian-smart-connections`, and `dataview` from `blacksmithgu/obsidian-dataview`, where
the release to take is 0.5.68, the one in the plugin directory. `task e2e:reset` keeps them. `task e2e:up` starts
with all of them off, so they do not disturb other tests, and the check switches them on. Each time Dataview is switched on it slows
Obsidian a little until the next start, so restart before you measure anything. Smart Connections downloads its
model the first time.

#### The load test

```shell
task e2e:load -- --agents 5 --window visible
task e2e:load -- --agents 5 --window minimized
task e2e:load -- --agents 5 --window minimized --hidden-for 330
task e2e:load -- --writes
task e2e:load -- --writes --transport mcp
task e2e:load -- --writes --append
```

It needs a running instance, fills the vault with 2,000 generated notes, creates one role
credential, gives each agent its own session, revokes the credential at the end, and prints
latencies, refusals, omissions, and a pass or fail per check. Run one at a time on an
otherwise idle machine, then `task e2e:reset`. After `task e2e:check`, restart the instance first: that check leaves Smart
Connections running, which then indexes the generated notes and freezes the window for up to a second. Results so far are in the
[phase 2 tracker](phase-2-tracker.md#results).

#### The comparison with the older API

```shell
task e2e:eval
task e2e:eval -- --agents 3
```

It puts the same generated notes in front of the older API with its MCP server and this plugin. The first form measures the
size of each answer in about 15 seconds. The second also gives Claude four tasks on each system and judges the files and the
answer, not what the agent claims. That uses the Claude limits of whoever runs it: 24 runs cost about 2.50 USD.

It needs a running instance and the built siblings `../obsidian-api` and `../obsidian-mcp-rest`, which it runs unchanged and
only in the isolated Obsidian. It removes its own notes at the end. Each agent run gets its own credential, so a stuck one
cannot fill the list of sessions for the others.

Four tasks are about loops, and only this plugin runs them: a note that somebody changes halfway, a search that finds
nothing, a note too long for one answer, and a feature that is off. They pass only within a set number of calls.

Three tasks need Dataview in the test vault and are skipped without it: what is overdue, a total for each group, and ticking a
task. Only this plugin runs them.

#### The guard, and why it is this shape

Every `e2e-*.sh` sources `scripts/e2e-env.sh`, and the vault policy runs while it
is sourced — before any script can act on the target. A probe contract refuses to
run when the target is under a `vault/` directory, or when the vault's own name
does not contain `test`. Both checks are needed, and they fail differently:

- The `vault/` check is the precise one. It is evaluated on the path as written
  **and** after symlink resolution, because the live vault is reached through
  `vault/Obsidian` and a link into that tree need not spell it.
- The name check is the backstop. It survives a symlink the path check cannot see,
  and it is the one an agent reading a directory listing will actually notice.

This is deliberately hard to satisfy by accident and cheap to satisfy on purpose.
The harness deletes and overwrites freely, and its intended reader is an agent
choosing the target, so the refusal has to hold when that choice is made by
something that does not know what a live vault is. A refusal names the path and
says what to do; it is never a silent no-op.

#### Reset, and what "known state" means

`task e2e:reset` deletes everything outside `.obsidian` and restores the seed from
`tests/fixtures/test-vault/`, which is version-controlled so the known state is
reviewable in a diff rather than being whatever the folder contained. It reports
every removed path individually, because "what did this leave behind" is only
answerable if the paths are named. It is idempotent, and it restores plugin
enablement, so an interrupted install cannot silently persist into the next run.

Two vault settings are pinned rather than left at their defaults:

- `trashOption: local`, so a delete through Obsidian's own UI leaves its evidence
  in the vault where reset can account for it, instead of in the user's Finder
  trash. The CLI's `delete` command hardcodes the system flag and ignores this
  setting; it is covered instead by the isolated `$HOME`, so it reaches neither the
  vault nor the user's trash.
- `promptDelete: false`, because the delete confirmation is a modal dialog that
  would block an automated run exactly as the trust prompt did.

The seed includes a deliberately NFD-decomposed filename. macOS returns that
spelling from a directory listing while Obsidian indexes the composed one, which is
the whole subject of the path normalisation work; reset must not "fix" it, and a
test asserts the form survives.

#### The recorded version

`task e2e:reset` and `task e2e:up` write `.obsidian/e2e-environment.json` into the
vault, recording the Obsidian app version, the installer version, the payload
filename, and the plugin version.

A probe answer is not reproducible without it. The 1.13.5 NFD regression is the
reason: the same question has different answers either side of that build, so an
answer with no version attached is an anecdote rather than a floor. Both Obsidian
versions are recorded because they are not the same thing — the installer version
ships in the bundle and gates the CLI, while the app version is the payload
downloaded into `userData` and is the code that actually runs. A machine where the
two disagree is normal, and is exactly when a bare "Obsidian 1.12.7" misleads.

`task e2e:status` prints the recorded version beside the current one, so a stale
marker is visible rather than silently wrong.

#### Why a second process is possible

Obsidian resolves its CLI socket from the home directory, and it takes
Electron's single-instance lock per `userData` directory. Pointing both at one
throwaway directory therefore yields a genuinely separate process whose CLI
socket cannot be confused with the running one.

Three details are load-bearing, and each exists because its absence produces a
dialog that no automated run can dismiss:

- **`HOME` and `--user-data-dir` must be the same directory.** They are what
  redirect the CLI socket and the instance lock together. Using `open` or
  `obsidian://` instead hands the request to the already-running Obsidian.
- **`--use-mock-keychain` is required.** Electron's `safeStorage` otherwise
  prompts for the login keychain at startup.
- **Restricted mode is turned off explicitly.** Obsidian shows a "trust this
  author" modal while the per-vault enable-plugin flag is unset, which blocks the
  run until a human clicks it. `plugins:restrict off` is the same action as that
  modal's button and settles the flag permanently for that vault.

The plugin is installed by **symlink**, so `task build` followed by
`plugin:reload` picks up a rebuild without reinstalling.

#### What the harness refuses to do

- It refuses to run against anything under a `vault/` directory, or any vault whose
  name lacks `test`.
- It identifies its instance by the PID in its own `SingletonLock` and verifies
  that PID's command line before sending any signal, so a stale or recycled PID
  cannot terminate the developer's Obsidian. It never matches on process name.
- It reads the developer's Obsidian directory only to copy the app payload, and
  never writes there. `cli: true` is set in the harness's own `obsidian.json`, so
  enabling automation for tests does not enable it for the real instance.
- It launches with `--use-mock-keychain`, so it cannot reach the login keychain
  even if a future feature wants real secret storage.

## Reading the request log

The settings have the folder, under Diagnostics. With [jq](https://jqlang.org), in that folder:

```sh
# Everything that was refused or failed
jq -c 'select(.status >= 400 or .level == "error")' api-*.jsonl
# One request, with the id from its answer. An error in the console has the same id
jq -c 'select(.request_id == "req_k3v9x2ab")' api-*.jsonl
# Requests and bytes for each tool, the largest first
jq -s 'map(select(.event == "request")) | group_by(.operation)
  | map({operation: .[0].operation, requests: length, bytes: (map(.bytes) | add)}) | sort_by(-.bytes)' api-*.jsonl
```

`task e2e:load -- --log off` runs the load test without the log, to compare.

## Toolchain constraints

- `task typecheck` is part of `task check` and must be clean. A type error that
  only esbuild tolerates is a release blocker.
- `task build` runs `tsc --noEmit` again on purpose, so a bundle can never be
  produced from code that does not type-check.
- The `obsidianmd/no-unsupported-api` lint rule compares every Obsidian API call
  against `minAppVersion`.
