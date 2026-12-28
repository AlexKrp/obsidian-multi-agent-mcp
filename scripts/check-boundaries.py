#!/usr/bin/env python3
"""Derive, record, and enforce the source structure of this repository.

Standard library only. The gate behind ``task architecture:spec:check``.

## Why this exists rather than a paragraph in ``docs/internal/architecture.md``

The audit that prompted it found that **every document in this repository cites
source paths that all resolve** — twenty files, zero phantom references — while
the *schematic* layer is badly stale. ``docs/internal/architecture.md`` still shows
``core/audit/``, ``core/changes/``, ``features/``, and ``adapters/mcp/``, none of
which exist, and omits ``src/contract/``, ``core/auth/``, ``core/features/``, and
``adapters/http/routes/``, all of which do.

That pattern is not random, and this script exists because of it. A document that
cites ``src/core/vault/paths.ts`` breaks the moment someone renames the file, so
somebody notices and fixes it. A schematic of *planned* directories can never
break, because planned directories do not exist to break. **Staleness lives
exactly where there is no mechanical check.** So the fix is not better prose; it
is to take the structure out of prose and put it under a check that compares it
against the filesystem.

This is the same move ``api/openapi.json`` already makes for the HTTP contract,
applied to the module graph. ``AGENTS.md`` states the principle — "``docs:check``
and ``contract:check`` are gates on the *generated* artifacts and not on prose" —
and this script extends it to the structure itself.

## What it produces

``architecture/structure.json`` — the module inventory, the internal import
graph, the derived findings, and the cycles that are known to exist. Generated,
committed, and compared byte-for-byte, so it is the *only* description of the
layout that cannot drift.

## What it enforces

The layering invariants from ``docs/internal/architecture.md``, as facts rather than as a
promise: the core does not reach into adapters or integrations, ``obsidian`` is
imported only by the plugin edge and ``integrations/``, and a feature never
imports another feature. Plus two checks no prose can hold: an internal import
specifier that does not resolve to a file, and the set of import cycles — which is
compared against a declared baseline so that *adding* a cycle fails and *removing*
one has to be acknowledged rather than inherited silently.
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src"
ARTIFACT = ROOT / "architecture" / "structure.json"

# The generator line written into the artifact, so a reader knows how to regenerate
# it and can tell from the file alone that it is not hand-maintained.
GENERATOR = "task architecture:spec"

# Layers, derived from the path. The order matters only for the summary counts.
#
# `entry` is the plugin edge: the two files that are allowed to hold a reference to
# the Obsidian runtime and to the lifecycle. Everything else reaches Obsidian
# through `integrations/`.
LAYERS: tuple[tuple[str, str], ...] = (
    ("adapters", "adapters"),
    ("contract", "contract"),
    ("core", "core"),
    ("features", "features"),
    ("integrations", "integrations"),
    ("entry", "src root"),
)

# Code-size threshold, in code lines. See `code_lines` for what is counted and
# `docs/internal/tooling.md` for why comments must not count toward it.
SIZE_THRESHOLD = 300

# The files permitted to import `obsidian`.
#
# `integrations/` implements the ports that `core/` declares, so it is the only
# place an Obsidian API may be called. `main.ts` and `settings.ts` are the plugin
# lifecycle and the settings tab. This is the same quarantine rule
# `src/types.ts` documents for unstable internals, stated where it can be
# enforced rather than only described.
OBSIDIAN_IMPORTERS = ("src/integrations/", "src/main.ts", "src/settings.ts")

# A route may import its siblings and these, and nothing else.
#
# A route may import these siblings and no other route. Filenames, not specifiers,
# because the graph is resolved to `.ts` paths before the comparison.
#
# This is an allowlist rather than a denylist, because "no route may import another
# route" passes today by accident and then permits every future sibling. The three
# named modules are the ones routes legitimately share: `mount.ts` is the
# registration seam, and the other two are shared vocabulary that has not yet been
# moved to the layer that owns it. Naming them turns that ambiguity into an
# enforced to-do list — each is a failure waiting to be resolved by a vertical move
# — instead of something a reader has to infer from the import graph.
#
# It was four. `search-read.ts` was the fourth, because it held the request-side
# budget fields — priority 2 of AGENTS.md owned by a search route. Those fields now
# live in `adapters/http/budget.ts` with the response schemas, and what remained is
# `adapters/http/search-schema.ts`, both at the adapter level where a route can
# reach them without importing a sibling route.
ROUTE_SIBLING_FILES = ("mount.ts", "note-read.ts", "search-runtime.ts")

# Known cycles, as the sorted member lists of their strongly connected components.
# `check` fails when the computed set differs in either direction.
#
# A cycle is not automatically a defect — a composition root and the modules it
# registers are a legitimate cycle — but an *undeclared* one is invisible damage.
# Declaring them means a new one is a diff in this file, and removing one is a
# deliberate edit rather than an accident nobody notices.
#
# The eleven-member component is the composition root: `app.ts` registers the
# routes, and a route imports the service seam the root types. That is the shape
# a composition root is supposed to have, so it is declared rather than forbidden.
# It is also the reason the route-to-route rule above has to exist at all — the
# routes are in a cycle together because they share a type that lives in the module
# registering them.
KNOWN_CYCLES: tuple[tuple[str, ...], ...] = (
    (
        "src/adapters/http/app.ts",
        "src/adapters/http/routes/browse.ts",
        "src/adapters/http/routes/capabilities.ts",
        "src/adapters/http/routes/changes.ts",
        "src/adapters/http/routes/context.ts",
        "src/adapters/http/routes/dataview.ts",
        "src/adapters/http/routes/health.ts",
        "src/adapters/http/routes/links.ts",
        "src/adapters/http/routes/note.ts",
        "src/adapters/http/routes/properties.ts",
        "src/adapters/http/routes/revision.ts",
        "src/adapters/http/routes/search-status.ts",
        "src/adapters/http/routes/search.ts",
        "src/adapters/http/routes/semantic.ts",
        "src/adapters/http/routes/sessions.ts",
        "src/adapters/http/routes/structure.ts",
    ),
    # The plugin lifecycle and the settings tab, which reads the shape `main.ts`
    # composes.
    ("src/main.ts", "src/settings.ts"),
)
#
# Removed: `core/budget.ts` ↔ `types.ts`. `types.ts` re-exported the budget vocabulary for
# convenience while `budget.ts` imported a *value* (`ApiError`) from that same barrel, so the
# convenience edge and the value edge closed a loop. The error vocabulary now lives in
# `src/errors.ts`, which imports nothing; `types.ts` re-exports it, so `budget.ts` no longer
# reaches the type barrel at all.
#
# Removed: `core/context/service.ts` ↔ `core/journal.ts`. The `ContextJournal` port was declared
# beside its *consumer*, so the journal imported the assembler to satisfy
# `ChangeJournal implements ContextJournal` while the assembler imported the journal for
# `ChangeJournal`. The port now lives beside its implementation and the shared `include`
# vocabulary in `core/context/includes.ts`, so the dependency runs one way.

IMPORT_SPECIFIER = re.compile(r"""from\s+['"](\.[^'"]+)['"]""")
EXTERNAL_SPECIFIER = re.compile(r"""from\s+['"]([^.'"][^'"]*)['"]""")

BLOCK_COMMENT = re.compile(r"/\*.*?\*/", re.DOTALL)
LINE_COMMENT = re.compile(r"(?m)^\s*//.*$")
TRAILING_COMMENT = re.compile(r"(?m)\s*//.*$")

failures: list[str] = []


def fail(message: str) -> None:
    failures.append(message)


def source_files() -> list[Path]:
    return sorted(p for p in SRC.rglob("*.ts") if p.is_file())


def layer_of(relative: str) -> str:
    if relative.startswith("src/integrations/"):
        return "integrations"
    if relative.startswith("src/adapters/"):
        return "adapters"
    if relative.startswith("src/contract/"):
        return "contract"
    if relative.startswith("src/core/"):
        return "core"
    if relative.startswith("src/features/"):
        return "features"
    return "entry"


def code_lines(text: str) -> tuple[int, int]:
    """Return (code lines, total lines).

    Comments and blank lines are excluded from the first number, and that
    exclusion is the whole point. Fifty-four percent of ``src/`` is comment and
    blank line, and that density is a deliberate asset: it is why ``paths.ts``
    records why it reimplements ``normalizePath``, and why ``core/runtime.ts``
    explains why the revision counter starts at 1. A threshold that counted those
    lines would measure documentation quality instead of complexity, and would
    fail the repository's best files first.

    Block comments are stripped before line comments so that a ``//`` inside a
    doc comment does not confuse the pass. The result is approximate — it will
    not recognise a ``//`` inside a string literal — so it is used for ordering
    and reporting rather than as a precise measurement.
    """
    stripped = BLOCK_COMMENT.sub("", text)
    stripped = LINE_COMMENT.sub("", stripped)
    stripped = TRAILING_COMMENT.sub("", stripped)
    code = sum(1 for line in stripped.splitlines() if line.strip())
    return code, len(text.splitlines())


def build_graph(paths: list[Path]) -> tuple[dict[str, set[str]], list[tuple[str, str]]]:
    """Return (internal edges keyed by source, unresolved specifier pairs)."""
    known = {p.relative_to(ROOT).as_posix() for p in paths}
    edges: dict[str, set[str]] = {}
    unresolved: list[tuple[str, str]] = []

    for path in paths:
        source = path.relative_to(ROOT).as_posix()
        text = path.read_text(encoding="utf-8")
        deps: set[str] = set()

        for specifier in IMPORT_SPECIFIER.findall(text):
            target = (path.parent / re.sub(r"\.js$", ".ts", specifier)).resolve()
            try:
                relative = target.relative_to(ROOT).as_posix()
            except ValueError:
                relative = ""
            if relative in known:
                deps.add(relative)
            else:
                unresolved.append((source, specifier))

        edges[source] = deps

    return edges, sorted(unresolved)


def cycles_of(edges: dict[str, set[str]]) -> list[tuple[str, ...]]:
    """Every pair in a cycle, as a sorted tuple.

    Strongly connected components are found with Tarjan's algorithm. A component
    larger than one node is a cycle; so is a component of one node that imports
    itself. Each is reported as the sorted set of its members, which is enough to
    identify the cycle and is stable across runs — reporting the traversal order
    instead would make the artifact depend on import evaluation order, which is
    exactly the incidental property ``sortComponents`` exists to avoid in the
    OpenAPI document.
    """
    index: dict[str, int] = {}
    low: dict[str, int] = {}
    stack: list[str] = []
    on_stack: set[str] = set()
    found: list[tuple[str, ...]] = []
    counter = 0

    for root in sorted(edges):
        if root in index:
            continue
        work: list[tuple[str, list[str], int]] = [(root, sorted(edges[root]), 0)]
        index[root] = low[root] = counter
        counter += 1
        stack.append(root)
        on_stack.add(root)

        while work:
            node, deps, position = work[-1]
            if position < len(deps):
                work[-1] = (node, deps, position + 1)
                successor = deps[position]
                if successor not in index:
                    index[successor] = low[successor] = counter
                    counter += 1
                    stack.append(successor)
                    on_stack.add(successor)
                    work.append((successor, sorted(edges[successor]), 0))
                elif successor in on_stack:
                    low[node] = min(low[node], index[successor])
                continue

            work.pop()
            if work:
                parent = work[-1][0]
                low[parent] = min(low[parent], low[node])
            if low[node] == index[node]:
                component: list[str] = []
                while True:
                    member = stack.pop()
                    on_stack.discard(member)
                    component.append(member)
                    if member == node:
                        break
                if len(component) > 1 or node in edges.get(node, set()):
                    found.append(tuple(sorted(component)))

    return sorted(found)


def check_invariants(edges: dict[str, set[str]]) -> None:
    """The layering invariants, as facts rather than a promise."""
    for source, deps in sorted(edges.items()):
        layer = layer_of(source)

        # The dependency-inversion rule. `core/` is the application core and must
        # not depend on delivery or infrastructure.
        if layer == "core":
            for target in sorted(deps):
                if layer_of(target) in {"adapters", "integrations", "contract", "features"}:
                    fail(
                        f"{source} imports {target}; nothing under src/core/ may import "
                        f"another layer. Move the shared part down, or declare a port in "
                        f"src/core/ and implement it in src/integrations/."
                    )

        # Feature isolation: cross-feature work goes through core/.
        if layer == "features":
            feature = source.split("/features/")[1].split("/")[0]
            for target in sorted(deps):
                if layer_of(target) == "features":
                    other = target.split("/features/")[1].split("/")[0]
                    if other != feature:
                        fail(
                            f"{source} imports {target}; a feature never imports another "
                            f"feature. Route the shared work through src/core/."
                        )

        # A route may not import another route except the four named siblings.
        #
        # This is deliberately narrow. An earlier version tried to allowlist every
        # module a route may touch, and that was wrong twice over: it duplicated
        # what a linter does better, and it enforced something that is not a
        # layering concern. `../middleware.ts` and `../../types.js` are the same
        # layer or a legitimate shared vocabulary — there is no architectural
        # invariant behind forbidding them. Route-to-route is different in kind,
        # because a route importing a route means the directory is a flowchart
        # rather than a set of responsibilities.
        if "/adapters/http/routes/" in source:
            for target in sorted(deps):
                if "/adapters/http/routes/" not in target:
                    continue
                if target.rsplit("/", 1)[-1] in ROUTE_SIBLING_FILES:
                    continue
                fail(
                    f"{source} imports {target}; a route may not import another route "
                    f"except its registered sibling ({', '.join(ROUTE_SIBLING_FILES)}). "
                    f"Move the shared vocabulary to the layer that owns it — budget "
                    f"fields to core/budget.ts, an admission seam to a core port."
                )


def check_obsidian_quarantine(paths: list[Path]) -> None:
    """`obsidian` may be imported only by the plugin edge and `integrations/`."""
    for path in paths:
        relative = path.relative_to(ROOT).as_posix()
        if relative in OBSIDIAN_IMPORTERS or relative.startswith(OBSIDIAN_IMPORTERS[0]):
            continue
        text = path.read_text(encoding="utf-8")
        # Matched against import specifiers rather than the raw text, so that a
        # module which mentions `obsidian` only in a comment is not reported.
        if re.search(r"""from\s+['"]obsidian['"]""", text):
            fail(
                f"{relative} imports obsidian; only {', '.join(OBSIDIAN_IMPORTERS)} may. "
                f"Declare the port in src/core/ and implement it in src/integrations/ — "
                f"that is what keeps the core testable without an Obsidian runtime."
            )


def build_artifact() -> dict:
    paths = source_files()
    edges, unresolved = build_graph(paths)

    for source, specifier in unresolved:
        fail(
            f"{source} imports {specifier!r}, which resolves to no file in src/. "
            f"An unresolvable specifier is a broken edge, not an external dependency."
        )

    check_invariants(edges)
    check_obsidian_quarantine(paths)

    cycles = cycles_of(edges)
    computed = {frozenset(c) for c in cycles}
    declared = {frozenset(c) for c in KNOWN_CYCLES}

    for added in sorted(computed - declared, key=sorted):
        fail(
            f"new import cycle: {' -> '.join(sorted(added))}. A new cycle is a diff in "
            f"KNOWN_CYCLES. Declare it if it is legitimate, or break it."
        )
    for removed in sorted(declared - computed, key=sorted):
        fail(
            f"KNOWN_CYCLES lists {' -> '.join(sorted(removed))}, which is no longer a cycle. "
            f"Remove the entry — a stale declaration hides the next real one."
        )

    importers: dict[str, list[str]] = {key: [] for key in edges}
    for source, deps in edges.items():
        for target in deps:
            importers[target].append(source)

    modules = []
    for path in paths:
        relative = path.relative_to(ROOT).as_posix()
        text = path.read_text(encoding="utf-8")
        code, total = code_lines(text)
        external = sorted(
            {
                specifier
                for specifier in EXTERNAL_SPECIFIER.findall(text)
                if not specifier.startswith(".")
            }
        )
        modules.append(
            {
                "path": relative,
                "layer": layer_of(relative),
                "code_lines": code,
                "total_lines": total,
                "external_imports": external,
                "internal_imports": sorted(edges[relative]),
                "importers": sorted(importers[relative]),
            }
        )

    counts: dict[str, int] = {name: 0 for name, _ in LAYERS}
    for module in modules:
        counts[module["layer"]] += 1

    return {
        "generator": GENERATOR,
        "note": (
            "Generated from src/ by scripts/check-boundaries.py. Do not edit: "
            "task architecture:spec:check regenerates and compares bytes, so a hand "
            "edit fails the gate. Run task architecture:spec to regenerate."
        ),
        "layers": {name: description for name, description in LAYERS},
        "counts": {
            "modules": len(modules),
            "by_layer": dict(sorted(counts.items())),
            "internal_edges": sum(len(deps) for deps in edges.values()),
            "known_cycles": len(declared),
            "over_size_threshold": sum(
                1 for m in modules if m["code_lines"] > SIZE_THRESHOLD
            ),
        },
        "size_threshold_code_lines": SIZE_THRESHOLD,
        # Sorted, not in declaration order. The artifact is compared byte-for-byte,
        # so emitting KNOWN_CYCLES as written would make reordering that constant
        # read as structural drift — the same incidental-ordering trap that
        # `sortComponents: 'alphabetically'` avoids in the OpenAPI document. The
        # declarations above stay grouped by what they are for; the artifact
        # groups them the one way a machine can compare.
        "cycles": sorted([sorted(cycle) for cycle in declared]),
        "modules": modules,
    }


def serialise(artifact: dict) -> str:
    return json.dumps(artifact, indent=2, sort_keys=False, ensure_ascii=False) + "\n"


def report_failures() -> int:
    for message in failures:
        print(f"FAIL  {message}", file=sys.stderr)
    if failures:
        print(f"\n{len(failures)} structural defect(s).", file=sys.stderr)
        return 1
    return 0


def main() -> int:
    if not SRC.is_dir():
        print("no src/ directory; nothing to describe", file=sys.stderr)
        return 0

    if len(sys.argv) > 1 and sys.argv[1] not in {"write", "check"}:
        print(f"usage: {Path(sys.argv[0]).name} [write|check]", file=sys.stderr)
        return 2

    mode = sys.argv[1] if len(sys.argv) > 1 else "check"
    rendered = serialise(build_artifact())

    if report_failures():
        return 1

    if mode == "write":
        ARTIFACT.parent.mkdir(parents=True, exist_ok=True)
        ARTIFACT.write_text(rendered, encoding="utf-8")
        print(f"wrote {ARTIFACT.relative_to(ROOT)}")
        return 0

    if not ARTIFACT.exists():
        print(
            f"{ARTIFACT.relative_to(ROOT)} does not exist; run `task architecture:spec`.",
            file=sys.stderr,
        )
        return 1

    if ARTIFACT.read_text(encoding="utf-8") != rendered:
        print(
            f"{ARTIFACT.relative_to(ROOT)} is stale. Run `task architecture:spec` to "
            f"regenerate it, and stage the result with the change that caused the drift.",
            file=sys.stderr,
        )
        return 1

    print(f"{ARTIFACT.relative_to(ROOT)} is current.")
    return 0


if __name__ == "__main__":
    sys.exit(main())