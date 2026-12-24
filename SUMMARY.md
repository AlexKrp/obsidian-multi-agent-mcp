# Agentic Obsidian API

An AI-first semantic vault API for Obsidian, with HTTP and MCP interfaces over
one shared core. AI agents are the primary users, and the API is built for agent
teams — up to five agents reading and writing the vault at once — not only for a single
agent in a pipeline.

Two priorities, in order: **durable contracts first**, then **token safety**.

## Documentation index

- [Documentation index](docs/README.md)
- [Product](docs/product.md)
- [Architecture](docs/architecture.md)
- [API contract](docs/api-contract.md)
- [Write model](docs/write-model.md)
- [Context retrieval](docs/context-retrieval.md)
- [Search](docs/search.md)
- [Agent tools](docs/agent-tools.md)
- [Credentials](docs/credentials.md)
- [Security](docs/security.md)
- [Concurrency](docs/concurrency.md)
- [Transport](docs/transport.md)
- [Integrations](docs/integrations.md)
- [Testing](docs/testing.md)
- [Tooling](docs/tooling.md)
- [Roadmap](docs/roadmap.md)
- [Phase 1 tracker](docs/phase-1-tracker.md)
- [Known issues](docs/known-issues.md)
- [Handoffs](docs/handoffs/)
- [Plans](docs/plans/)
- [Research](docs/research/)
- [Phase 5a tracker](docs/phase-5a-tracker.md)
- [Phase 3 tracker](docs/phase-3-tracker.md)
- [Phase 2 tracker](docs/phase-2-tracker.md)
- [Phase 1 findings](docs/phase-1-issues.md)
- [Budget knob rename map](docs/budget-knob-names-mapping.md)
- [Compatibility](docs/compatibility.md)
- [Knowledge API needs](docs/knowledge-api-needs.md)
- [Open decisions](docs/open-decisions.md)
- [Obsidian API audit](docs/audit-obsidian-api.md)
- [Hono HTTP adapter audit](docs/audit-hono-http.md)
- [Repository audit](docs/audit-repository.md)

## Current direction

A small always-on **core** — the response envelope and stable error codes,
capabilities, health, note read, revision read, and audit — plus **N toggleable
features**, every one of them off by default. Enabling one is a deliberate act,
and a disabled feature returns a typed `FEATURE_DISABLED` naming the toggle
rather than a 404 or an empty success.

Everything in the first release works with **zero third-party plugins** installed.
Smart Connections, Templater, and Dataview gate later features behind typed
adapters in `src/integrations/`, which are the only code permitted to reach into
another plugin's internals.

Search is split by path — `/v1/search/text`, `/v1/search/metadata`,
`/v1/search/semantic` — so the URL guarantees what the caller receives. Lexical
results are never presented as semantic results.

Reads are bounded in **bytes**, and every response declares truncation and **names
what it omitted and why**, so an agent can always tell a complete answer from a
partial one. Writes are plan, apply, verify, undo, with content-hash revisions
and idempotency keys, using optimistic concurrency rather than locks so a team
of writers cannot silently lose an edit.

`Taskfile.yml` is the only supported interface to the repository. Discover the
contract surface with `task contracts:list`.
