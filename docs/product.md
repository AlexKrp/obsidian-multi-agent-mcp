# Product

## Identity

- Product: **Agentic Obsidian API**
- Plugin display name: **Agentic Obsidian**
- Plugin ID: `agentic-obsidian-api`
- MCP server: `agentic-obsidian`
- API version: `v1`

> An AI-first semantic vault API for Obsidian, with HTTP and MCP interfaces for
> search, retrieval, and safe vault changes.

The name does not imply official affiliation with Obsidian or with the original
Obsidian API project.

`isDesktopOnly` is `true`: mobile Obsidian runs on Capacitor with no Node
runtime, so a listener cannot exist there.

## Target users

Approximately 95% of usage is expected to come from AI agents rather than
human-operated clients.

The product optimizes for:

- Reliable tool calls
- Low ambiguity
- Compact structured responses
- Safe autonomous writes
- Semantic retrieval
- Recoverable errors
- Deterministic behavior
- Auditability
- Team coordination

## Two priorities

Everything is judged against these, in order. When they conflict, the first
wins.

### 1. Durable contracts first

The contract **is** the product. An agent built against a contract can be written
once and keep working; one built against an implementation detail cannot.

- Define the contract before implementing it.
- One schema per route, written once; the OpenAPI document is generated from it.
- What exists in the contract stays. Removing or renaming a field is a breaking
  change and requires a new version namespace.
- Rewriting the implementation must not move the contract.
- Enforced mechanically by `task contract:check`.

### 2. Token safety

Every byte returned is spent from an agent's context window, and a team of
agents multiplies that.

- Budget in bytes, not item counts.
- Every response declares truncation and **names what it omitted and why**.
- Let agents ask for less.
- Structured responses only; no prose an agent must parse.
- One uniform envelope.
- A response schema that omits truncation metadata must not typecheck.

## Built for a team

This is not only for one agent in a pipeline. It must stay correct and useful
when **a team of up to five agents reads and writes the vault at once**, with a
lead that splits the work and settles conflicts — see
[concurrency.md](concurrency.md) for what that forces: optimistic concurrency
rather than locks, one session per agent, per-credential budgets with a global
circuit breaker, an in-flight cap, and a durable change journal rather than a log.

A swarm — ten or more agents with no lead — is not a supported target. The write
guarantees would still hold, but search capacity and conflict handling at that
scale are unproven, and an unproven claim is not made.

## Main workflow

```text
capabilities → search → context → propose → inspect diff → apply → verify → undo
```

## Design principles

1. Structured responses over human-oriented text
2. Explicit operations over ambiguous commands
3. Plan/apply writes
4. Revision-based conflict detection
5. Scoped, revocable, least-privilege credentials
6. Bounded results and context budgets, with omissions declared
7. Provenance and auditability
8. Provider-independent retrieval
9. HTTP and MCP backed by one core implementation
10. Clear trust boundaries for vault content
11. Never present a degraded result as a complete one
12. The URL guarantees what you get: no mode parameters that can surprise

## What this is

A **general substrate** for an agent-first knowledge base: read content, search
it semantically or lexically, assemble bounded context, and write safely with
revisions and an audit trail.

It is deliberately **not a governance engine**. Validators, relationship graphs,
stable identifiers, evidence records, and publication gates are a layer built *on*
this API, not part of it. A vault that already has such a system keeps it and
gains a proper write path; a vault that has none still gets a complete API.

The test: remove any rules layer and the API should still be complete and useful.

## What this is not

- Not a general-purpose Obsidian automation API. Commands are not built, and templates are behind their own
  toggle, precisely because they are dangerous.
- Not a governance engine, and not a reimplementation of one. See "What this is"
  above.
- Not a replacement for Obsidian's UI. Every operation is expressible without
  one, and no API call ever opens a picker or prompt. The one exception is the notice that asks whether a `lead`
  may change notes.
- Not dependent on third-party plugins for its core value. Everything in the
  first release works with zero integrations installed.
- Not a swarm platform, and not a team orchestrator. It does not assign work or merge
  conflicting edits.
- Not multi-tenant. It is a local, single-user plugin, and the security model
  reflects that honestly rather than pretending otherwise.
- Not a distributed system. Safety is guaranteed against writers that reach this
  API; a human editing the same note in Obsidian at the same moment is out of
  scope, and that boundary is stated rather than assumed.
