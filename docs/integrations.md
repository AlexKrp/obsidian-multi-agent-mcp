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
| Smart Connections | `search` | Semantic and hybrid search |
| Templater | `templates` | Template execution |
| Dataview | `dataview` | Dataview queries |
| periodic-notes | periodic note features | Periodic note resolution |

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
  install, enable, or wait for indexing to finish.

## Load behavior

The plugin loads and reports missing capabilities. It does not hard-fail. A hard
fail is permitted only if it names the missing plugin and the recovery steps, and
it is not the default: refusing to load leaves the user with no diagnostics at
all.

## Indexing

Semantic index freshness is part of the contract, not an implementation detail.
`GET /v1/search/status` reports status, vault revision, index revision, pending
changes, and staleness. See [search.md](search.md).

A plugin that is installed and enabled but still indexing reports
`INTEGRATION_UNAVAILABLE` with the reason `not_ready`, and the caller decides
whether to wait, continue with a warning, or report stale results. The API never
substitutes lexical results for semantic ones.

## Adding an integration

1. Declare the dependency in the toggle registry.
2. Write a typed adapter in `src/integrations/` implementing the port.
3. Expose it through the `DependencyProbe` port only.
4. Add the states it can report to the capability report.
5. Cover the unavailable, not-ready, and available paths with tests.

If a step requires reaching into `app.plugins.*` from outside
`src/integrations/`, the design is wrong.
