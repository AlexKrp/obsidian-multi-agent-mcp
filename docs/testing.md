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

`task contract:check` verifies:

- Every registered route has a schema. An un-schema'd route cannot exist.
- The generated document matches the checked-in `api/openapi.json`.
- **No breaking change against the committed baseline**: a removed path, an added
  required field, or a removed response field fails the gate.
- Every error code in a schema exists in `src/types.ts`.
- Every scope referenced by a route or tool exists in the toggle registry.

The baseline is the document committed at `HEAD`, so there is no extra baseline
file to maintain.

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
- `last_used_at` stamped on an authenticated request and absent otherwise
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
  and `mtime` untouched. This underpins the whole optimistic model and is
  currently unverified against the supported Obsidian range.
- Two concurrent writes to the same file, one rejected
- Idempotency key replay returning the original result
- Concurrent requests with the **same** idempotency key serialised, not both applied
- A single-file failure leaving the key reusable, and a multi-file partial
  failure consuming it
- Re-runnable operations tolerated under contention; position-dependent ones
  rejected
- Multi-file partial failure reported per file, never as unqualified success
- Undo from the journal restoring the recorded revision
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

## Toolchain constraints

- `task typecheck` is part of `task check` and must be clean. A type error that
  only esbuild tolerates is a release blocker.
- `task build` runs `tsc --noEmit` again on purpose, so a bundle can never be
  produced from code that does not type-check.
- The `obsidianmd/no-unsupported-api` lint rule compares every Obsidian API call
  against `minAppVersion`.
