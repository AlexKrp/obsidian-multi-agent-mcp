# Compatibility

## Relationship to the reference project

`../obsidian-api` is a **behavioral reference — not a foundation, not a
dependency, not a spec.** Its own audit
(`../obsidian-api/obsidian-api-audit-report-2026-09-22.md`, `decision: no-go`)
records 16 findings and 10 release-gate failures. It is *mostly* working, which
makes it a more dangerous template rather than a safer one: its shape looks
authoritative while its behavior is unverified.

### What was taken, and why

Four things in it were genuinely better than the first draft here, and are
carried forward:

| Taken | From | Why it was right |
| --- | --- | --- |
| `properties`, not `frontmatter` | Its route naming | Obsidian's own user-facing term, not the internal method name |
| Separate lexical and semantic search paths | `/search/simple/` and `/search/smart` | The URL guarantees what you get, so lexical results can never be returned for a semantic request. Better than a `mode` parameter |
| Numeric `HTTP status * 100 + subcode` error convention | Its `ErrorCode` enum | A single source of truth for status derivation. Our codes are strings, but the principle of one table is kept |
| Quarantining unstable internals behind explicit interfaces | Its `types.ts` shims | Good practice, and a reason its internals were at least legible |

Two more of its *ideas* were kept in improved form: an injected context object
rather than globals, and a `documentMap` / `availableTargets` payload on a failed
targeted edit so an agent can self-correct. Structured content negotiation is
preserved as a principle.

### A pattern worth citing from elsewhere

A vault-local Templater integration — a personal extension, not part of any API —
already guards its ADR id ledger with a compare-and-retry precondition **inside** a
`vault.process` callback, and creates notes with `vault.create` carrying the
comment *"Never use modify or adapter.write."*

That is the correct write pattern, arrived at independently, and it is the one
this project most needs to get right. `docs/concurrency.md` adopts it rather than
inventing a variant, and `docs/testing.md` records that the behaviour it depends
on — a throwing callback aborting the write — still needs verifying against the
supported Obsidian range.

It is also a useful shape to copy in general: a mature, tested, read-only rules
layer that stays *outside* the API and consumes it, rather than being absorbed
into it. See [architecture.md](architecture.md).

### What is deliberately not carried forward

Its `/openapi.yaml` was declared in `PUBLIC_PATHS` and then never implemented —
no spec, no route. The whole idea of a declared-but-absent contract is rejected
here: the document is generated from the routes, and the route table and the
document cannot disagree because one produces the other.

Its authorization model — one bearer token that could list tags, delete files,
invoke any Obsidian command, and submit text to Templater — is the single worst
defect in the audit, and is the reason [credentials.md](credentials.md) exists.

Also not carried forward: scheme-based transport security, a `corsOrigin: "*"`
default, an unauthenticated certificate download, an over-privileged certificate,
unguarded read-modify-write, unanchored first-occurrence text replacement, line-
numbered task mutation, and raw third-party error messages.

## Independence

The new project is developed independently, with:

- A new plugin identity
- A new `/v1` namespace
- A new security model
- Shared internal services for HTTP and MCP
- No assumption that the old implementation should be copied

A `/legacy/*` compatibility adapter is deferred until real migration demand
exists. Building it speculatively would create a second contract to maintain,
which is the opposite of priority 1.

## Licensing and attribution

The reference project is MIT-licensed. Preserve the required notice if code from
it is copied or adapted. If implementation stays independent, the README may still
acknowledge it as a behavioral reference.

Do not imply official endorsement or ownership of the original project, and do
not reuse its plugin identifier.

## Sibling project boundaries

`../obsidian-api` and `../obsidian-mcp-rest` are out of scope unless a task names
them. Searches, builds, and tests are scoped to this repository, and neither is
modified from here. This project supersedes the two-plugin arrangement entirely:
both adapters ship in one plugin, so there is no cross-plugin version skew to
manage. See [architecture.md](architecture.md).
