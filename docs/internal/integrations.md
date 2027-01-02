# Integrations

Third-party plugins that gate features. Every integration is behind a feature
toggle and is reached only through a typed adapter in `src/integrations/`.

## Principle

**Nothing in the core reads a third-party plugin's internals.** `app.plugins.*`
and `app.internalPlugins.*` are reachable from `src/integrations/` and nowhere
else. The core declares the `DependencyProbe` port; an integration implements it.

Two reasons. Unstable internals are quarantined behind explicit local interfaces
so a third-party update is a one-file change rather than a search-and-replace. And
it keeps the core testable without an Obsidian runtime, which is what allows the
capability report, the feature gate, and the search services to be unit tested
as pure functions.

## Core needs no integration

Everything in the first release is available from core Obsidian APIs alone:

- Note content, headings, properties, tags
- Links, backlinks, unresolved links
- Lexical and metadata search
- Context assembly
- Revisions, audit, capabilities

This is deliberate. The API is useful with zero third-party plugins installed,
and an agent that gets `INTEGRATION_UNAVAILABLE` learns something real rather
than silently receiving degraded results.

## Gated integrations

| Plugin | Gates | Role |
| --- | --- | --- |
| Smart Connections | `search` | Semantic search and related notes. Built |
| Templater | `templates` | `create_from_template`. Built, see [security.md](security.md#templates-are-programs) |
| Dataview | `dataview` | `query_dataview`. Built, see [search.md](search.md#dataview-queries), and for users the [guide](../guide/dataview.md) |

Weekly, monthly, and yearly notes are not planned. Daily notes need no third-party plugin: `GET /v1/daily-note` reads the settings of Obsidian's own Daily notes
plugin. Those are not in its public API, so only `src/integrations/obsidian-app.ts` touches them, and
`task e2e:check` asks a real Obsidian about them.

Electron is not in the public API either. `src/integrations/background-speed.ts` uses one option of it, to keep Obsidian fast while its window is
out of sight, and does without where it is missing.

## Capability discovery

Dependency state is reported by `GET /v1/capabilities` and the `vault_capabilities`
MCP tool. The report distinguishes four states, because a plugin can be installed
and still not usable:

```json
{
  "id": "search",
  "label": "Semantic search",
  "enabled": true,
  "unavailable_reason": "INTEGRATION_UNAVAILABLE",
  "missing_dependencies": ["smart-connections"],
  "required_scopes": ["search:read"],
  "hot_reloadable": true
}
```

`enabled` is the user's toggle. `missing_dependencies` is the environment. The two
are independent, and a caller can tell "nobody turned this on" from "it is on but
Smart Connections is not installed" without inference.

`installed`, `enabled`, and `ready` are reported separately per dependency,
because a plugin may be installed, enabled, and still be indexing.

## Dependency errors

One stable code, with the specifics in `details`:

```text
INTEGRATION_UNAVAILABLE
```

Used with `details.missing_dependencies` naming the plugins, and a message that
names them too. The plugin must not collapse a missing integration into
`INTERNAL_ERROR`.

An earlier draft proposed separate codes per integration —
`SMART_CONNECTIONS_UNAVAILABLE`, `TEMPLATER_NOT_READY`, and so on. That was
rejected: it multiplies the code list for no gain, because the *remedy* is always
the same — install or enable the named plugin. One code plus a named dependency
list is more compact and more actionable.

The two states that are genuinely different stay distinct:

- `FEATURE_DISABLED` — nobody enabled the toggle. Fix: the user enables it.
- `INTEGRATION_UNAVAILABLE` — the toggle is on, the plugin is not usable. Fix:
  install, update, enable, or wait for indexing to finish. The message names the
  oldest version that works and the page to install it from.

`REQUIRED_PLUGINS` in `src/core/dependencies.ts` holds the name, the oldest version, and the page of each plugin. An older version counts as
missing. Raise a version only when `task e2e:check` no longer passes with it, or when an adapter starts to need something newer.

## Load behavior

The plugin loads and reports missing capabilities. It does not hard-fail. A hard
fail is permitted only if it names the missing plugin and the recovery steps, and
it is not the default: refusing to load leaves the user with no diagnostics at
all.

## Indexing

Smart Connections tells how fresh its index is per note, so semantic results say `stale` and count what is
unindexed. See [search.md](search.md#semantic-search). While it loads, the answer is `INTEGRATION_UNAVAILABLE`,
marked retryable. The API never substitutes lexical results for semantic ones.

## Templates

`knowledge-api-needs.md` frames the template requirement better than the
Templater integration does, and the plugin should follow it: **contract →
prepare → create**, where `prepare` validates with no side effects and returns a
structured error list.

That is what an agent needs — a machine-readable contract it can satisfy *before*
it writes. Templater is a JS engine, so it only runs the user's own templates here, never caller text. A first-party declarative template
contract is both safer and more agent-friendly, and it is cheap.

**If we own one thing first-party, make it the template contract.** Embeddings are
expensive and privacy-weighted. The contract is neither.

## A pre-existing rules layer is a consumer, not a dependency

A vault may already contain its own validators, relationship graph, id
allocation, and evidence producers. If so, they are a **consumer** of this API,
and the correct relationship is:

- The rules layer reads through the API, computes a prepared payload, and returns
  it.
- The API applies it, under a revision precondition, with an idempotency key and a
  journal entry.

**The API holds no governance schema and reimplements no rules.** Two reasons: a
second implementation drifts from the first, and rules change on a different
cadence than the substrate does.

The practical test: if the rules layer were removed, the API should still be a
complete, useful vault API. If instead the API could not validate or publish
anything without it, the boundary has been drawn in the wrong place.

See [architecture.md](architecture.md) for the `prepare` seam.

## Adding an integration

1. Declare the dependency in the toggle registry.
2. Write a typed adapter in `src/integrations/` implementing the port.
3. Expose it through the `DependencyProbe` port only.
4. Add the states it can report to the capability report.
5. Cover the unavailable, not-ready, and available paths with tests.

If a step requires reaching into `app.plugins.*` from outside
`src/integrations/`, the design is wrong.
