# Multi-Agent MCP documentation

**Using the plugin? Read the [user guide](../guide/) instead.** The rest of this folder is for developers and agents.

The specification for the API. Read the entry point for your task, then the
documents it points to.

The project has two priorities, in order: **durable contracts first**, then
**token safety**. It is built for a team of up to five agents reading
and writing the vault at once, not only for a single agent in a pipeline. A swarm
is not a supported target; see [concurrency.md](concurrency.md#the-team-model).

## Start here

| Document | Read it when |
| --- | --- |
| [Product](product.md) | Scope, identity, the two priorities, and what this is not |
| [Architecture](architecture.md) | Adding a service, route, adapter, or tool |
| [Roadmap](roadmap.md) | Deciding what to build next |
| [Known issues](known-issues.md) | Choosing a bug to fix, or meeting a problem that may be known |
| [Plans](plans/) | Picking up the next task, or checking what is in flight |
| [Research](research/) | Checking what was already looked up or measured, with its sources |
| [Phase 5a tracker](phase-5a-tracker.md) | What read-only MCP delivered, and the team runs in real Obsidian |
| [Phase 3 tracker](phase-3-tracker.md) | What Phase 3 delivered, and the load test while minimized |
| [Phase 2 tracker](phase-2-tracker.md) | The team load test and its results |
| [Phase 1 tracker](phase-1-tracker.md) | What Phase 1 delivered, and the probe answers |
| [Phase 1 findings](phase-1-issues.md) | A known divergence, or what a structural review already settled |
| [Budget knob rename map](budget-knob-names-mapping.md) | Before renaming a request knob — the two namespaces sharing these words, and what must not change |

## The contract

| Document | Read it when |
| --- | --- |
| [API contract](api-contract.md) | Any endpoint, error code, envelope, limit, or pagination change |
| [Write model](write-model.md) | Implementing anything that mutates the vault |
| [Context retrieval](context-retrieval.md) | Assembling a note bundle for an agent |
| [Search](search.md) | Search endpoints, budgets, and index freshness |
| [Agent tools](agent-tools.md) | The MCP surface and tool scope mapping |

## Operating safely

| Document | Read it when |
| --- | --- |
| [Credentials](credentials.md) | Authentication, authorization, tiers, and attribution |
| [Security](security.md) | Threat model, path policy, limits, secrets, trust boundary |
| [Concurrency](concurrency.md) | Anything contending — budgets, caps, caching, writes |
| [Transport](transport.md) | Listeners, CORS, TLS, and the desktop-only constraint |
| [Integrations](integrations.md) | Smart Connections, Templater, Dataview. For users: [Dataview guide](../guide/dataview.md) |

## Governance

| Document | Read it when |
| --- | --- |
| [Testing](testing.md) | Writing or running tests |
| [Tooling](tooling.md) | Build, lint, dependencies, or contract tooling |
| [Compatibility](compatibility.md) | Anything involving `../obsidian-api` |
| [Knowledge API needs](knowledge-api-needs.md) | Governed knowledge, evidence, and exception workflows |
| [Open decisions](open-decisions.md) | Before assuming an unresolved decision |

## Audits

Audits are point-in-time reviews of code that already exists. They are evidence, not spec:
where an audit and `docs/` disagree about what the code *does*, the code is right and the
audit is the record that was taken at commit `823b7dd`.

| Document | Read it when |
| --- | --- |
| [Obsidian API audit](audit-obsidian-api.md) | Checking this plugin's use of the Obsidian API against the official reference |
| [Hono HTTP adapter audit](audit-hono-http.md) | Changing `src/adapters/http/` |
| [Repository audit](audit-repository.md) | Whole-codebase bugs, risk, scale, and leanness; start here if an audit is new to you |

## Status

These documents describe the agreed design. Phases 0 to 5 are complete. The search index and the
integrations, phase 6, are next. The [roadmap](roadmap.md) says what the phases are, and the
[phase 1 tracker](phase-1-tracker.md) records what was delivered and what is still
blocked. API details become executable contract tests as they are implemented, and
an endpoint is not complete until its contract test passes.

One audit finding remains open by choice: `F6` in
[phase 1 issues](phase-1-issues.md), eight modules over the size guidance. It is
reported rather than gated, because a threshold calibrated before any decomposition
work would block every unrelated change.

Where code and these documents disagree, one of them is wrong. Say which.
