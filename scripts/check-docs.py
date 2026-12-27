#!/usr/bin/env python3
"""Check that the documentation set is complete, cross-linked, and resolvable.

Standard library only. This is the gate behind ``task docs:check``.

The repository treats ``docs/internal/`` as the specification, so an orphaned document is
a real defect: nothing would tell an agent that it exists. This script enforces
three rules:

1. Every ``docs/internal/*.md`` file is indexed by ``docs/internal/README.md``, ``SUMMARY.md``, and
   the documentation table in ``AGENTS.md``.
2. Every Markdown link in the documentation set resolves to a file that exists.
3. Those indexes agree with each other on the document set.

A reference is recognised in two forms: a Markdown link such as
``[Product](product.md)``, and a backticked repository-relative path such as
``docs/internal/product.md``. Backticked text containing whitespace or angle brackets is
treated as an illustrative command, not a reference, so snippets such as
``cat ./.agent/skills/<name>/SKILL.md`` are never resolved.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DOCS = ROOT / "docs" / "internal"
GUIDE = ROOT / "docs" / "guide"

# Files that must index the whole documentation set.
INDEXES = ("docs/internal/README.md", "SUMMARY.md", "AGENTS.md")

# Documentation and orientation files whose references are resolved.
LINKED = INDEXES + (
    "CONTRIBUTING.md",
    "docs/internal/product.md",
    "docs/internal/architecture.md",
    "docs/internal/api-contract.md",
    "docs/internal/write-model.md",
    "docs/internal/security.md",
    "docs/internal/compatibility.md",
    "docs/internal/roadmap.md",
    "README.md",
    *(f"docs/guide/{p.name}" for p in sorted(GUIDE.glob("*.md"))),
)

# Directories whose Markdown is generated or vendored and must not be resolved.
IGNORED_PARTS = ("node_modules", ".husky", ".git")

REQUIRED_DOCS = ("product.md", "architecture.md", "api-contract.md")

# Repository-relative prefixes that are code locations rather than documents.
CODE_PREFIXES = ("src/", "scripts/", ".agent/", ".githooks/")

MARKDOWN_LINK = re.compile(r"\]\(([^)\s]+)\)")
BACKTICKED_PATH = re.compile(r"`([^`\n]+)`")

failures: list[str] = []


def fail(message: str) -> None:
    failures.append(message)


def doc_set() -> set[str]:
    if not DOCS.is_dir():
        return set()
    return {f"docs/internal/{p.name}" for p in sorted(DOCS.glob("*.md"))}


def is_illustrative(token: str) -> bool:
    """Backticked text that is a command or placeholder rather than a path."""
    return bool(token) and (
        any(character.isspace() for character in token)
        or "<" in token
        or ">" in token
        or "*" in token
    )


def resolve(source: Path, target: str) -> Path | None:
    """Resolve a reference the way a reader would: relative to its own document
    first, then relative to the repository root.

    The `#anchor` is stripped first: a reader follows `doc.md#section` to `doc.md`,
    and resolving the fragment as part of the path made every cross-reference to a
    heading fail in the documents this gate checks. Only the file's existence is
    decided here — whether the anchor names a heading is not this function's claim.
    """
    target = target.split("#", 1)[0]
    if not target:
        return None
    if target.startswith("/"):
        candidate = Path(target)
    else:
        candidate = (source.parent / target).resolve()
        if not candidate.exists():
            fallback = (ROOT / target).resolve()
            if fallback.exists():
                candidate = fallback
    return candidate


def references(source: Path, text: str) -> set[str]:
    """Repository-relative Markdown paths this file points at."""
    found: set[str] = set()

    for target in MARKDOWN_LINK.findall(text):
        if target.startswith(("http://", "https://", "#", "mailto:")):
            continue
        if is_illustrative(target):
            continue
        candidate = resolve(source, target)
        if candidate is not None and is_inside_docs(candidate):
            found.add(f"docs/internal/{candidate.name}")

    for token in BACKTICKED_PATH.findall(text):
        if is_illustrative(token):
            continue
        if token.startswith("docs/internal/") and token.endswith(".md"):
            found.add(token)

    return found


def is_inside_docs(path: Path) -> bool:
    try:
        path.relative_to(DOCS.resolve())
    except ValueError:
        return False
    return path.suffix == ".md"


def check_indexes(docs: set[str]) -> None:
    for index in INDEXES:
        path = ROOT / index
        if not path.is_file():
            fail(f"missing {index}")
            continue
        listed = references(path, path.read_text(encoding="utf-8"))
        # The documentation index is not required to link to itself.
        required = docs - {index}
        for document in sorted(required - listed):
            fail(f"{index} does not index {document}")
        for document in sorted(listed - docs):
            fail(f"{index} references {document}, which does not exist")


def check_links() -> int:
    checked = 0
    for relative in LINKED:
        path = ROOT / relative
        if not path.is_file():
            continue
        text = path.read_text(encoding="utf-8")
        for target in sorted(set(MARKDOWN_LINK.findall(text))):
            if target.startswith(("http://", "https://", "#", "mailto:")):
                continue
            if is_illustrative(target):
                continue
            if any(part in target.split("/") for part in IGNORED_PARTS):
                continue
            candidate = resolve(path, target)
            if candidate is None or not candidate.exists():
                fail(f"{relative} links to {target}, which does not exist")
            checked += 1
    return checked


def check_code_references() -> int:
    """Backticked cross-repository references must still resolve."""
    checked = 0
    for relative in LINKED:
        path = ROOT / relative
        if not path.is_file():
            continue
        for token in sorted(set(BACKTICKED_PATH.findall(path.read_text(encoding="utf-8")))):
            if is_illustrative(token) or not token.endswith(".md"):
                continue
            if token.startswith(("docs/", *CODE_PREFIXES)):
                continue
            if any(part in token.split("/") for part in IGNORED_PARTS):
                continue
            if token.startswith(("/", "~/")):
                continue
            # A neighbouring project can only be checked where it is checked out, which CI is not.
            neighbour = re.match(r"\.\./([^/]+)/", token)
            if neighbour and not (ROOT / neighbour[1]).exists() and not (ROOT.parent / neighbour[1]).exists():
                continue
            candidate = resolve(path, token)
            if candidate is None or not candidate.exists():
                fail(f"{relative} references {token}, which does not exist")
            checked += 1
    return checked


#: Documents whose `src/` and `scripts/` paths name **another repository's** files.
#:
#: `docs/internal/knowledge-api-needs.md` maps the API onto an existing knowledge-governance system —
#: its `config/`, `validators/`, `evidence/`, `templater/`, and `scripts/` all live in that
#: system's vault, and several have never existed under this repository's root. The document says
#: so at the head of the table.
#:
#: Named per document rather than exempted by prefix, because the rule a reader needs is "these
#: particular names belong to a different tree". A prefix exemption would silently disable the
#: check for any document that happened to use `scripts/`, which is exactly the hole this work
#: closed. The list is meant to stay short: a second entry means a document is documenting paths
#: it does not own, which is worth fixing rather than excepting.
EXTERNAL_CODE_REFERENCE_DOCS = ("docs/internal/knowledge-api-needs.md",)


def is_vendored(relative: str) -> bool:
    """Whether a document's code references describe another project.

    `.agent/skills/` holds third-party skill documentation whose `src/` examples are about
    *their* repositories — an Obsidian plugin's `src/scss/`, a Hono app's `src/client.ts`.
    Resolving those against this repository would fail permanently and correctly, so they are
    excluded rather than "fixed": the reference is not wrong, it answers to a different tree.
    """
    return relative.startswith(".")


def source_reference(token: str) -> str | None:
    """The path part of a backticked code reference, or None if it is not one.

    Strips a trailing `:line` or `:line-line` so `src/core/budget.ts:243` checks the file.
    A reference with no line suffix is returned unchanged.
    """
    head = token.split(":", 1)[0]
    return head if head.startswith(CODE_PREFIXES) else None


def check_source_references() -> int:
    """Backticked `src/`, `scripts/`, and `.githooks/` paths must resolve.

    ## Why this exists separately from `check_code_references`

    That function skips `CODE_PREFIXES`, so **every** code reference in the documentation set
    went unchecked — 101 of them at the time this was written. The skip predates the rule and
    was there so illustrative snippets like `` `./.agent/skills/<name>/SKILL.md` `` would not be
    resolved. It had the effect of exempting the references most likely to rot: a `file:line`
    into a source file goes stale the moment anything above it moves, and nothing said so.

    ## The scope is every document, not only the linked ones

    The code references live mostly in documents outside `LINKED` — `phase-1-issues.md` alone
    has 20. Checking only the linked set would have passed while leaving the densest set of
    references unchecked, which is the same error in a new place.

    ## What it found

    Three stale `file:line` references in `docs/internal/phase-1-tracker.md`, moved by the F8 port and
    error-vocabulary moves, and two scripts in `docs/internal/knowledge-api-needs.md` that were never
    written. Both are recorded in `docs/internal/phase-1-issues.md`.
    """
    checked = 0
    for path in sorted(DOCS.glob("*.md")):
        relative = f"docs/internal/{path.name}"
        if is_vendored(relative) or relative in EXTERNAL_CODE_REFERENCE_DOCS:
            continue
        text = path.read_text(encoding="utf-8")
        for token in sorted(set(BACKTICKED_PATH.findall(text))):
            if is_illustrative(token):
                continue
            candidate = source_reference(token)
            if candidate is None:
                continue
            if any(part in candidate.split("/") for part in IGNORED_PARTS):
                continue
            if candidate.endswith("/"):
                # A directory mentioned as a destination rather than a file. Existence is
                # still checked, because naming a directory that does not exist is the same
                # error as naming a file that does not.
                pass
            if not (ROOT / candidate).exists():
                fail(f"{relative} references {candidate}, which does not exist")
            checked += 1
    return checked


def check_structure(docs: set[str]) -> None:
    readme = DOCS / "README.md"
    if readme.is_file() and "Status" not in readme.read_text(encoding="utf-8"):
        fail("docs/internal/README.md must state the documentation status")
    for name in REQUIRED_DOCS:
        if f"docs/internal/{name}" not in docs:
            fail(f"docs/internal/{name} is required and must not be removed")


def main() -> int:
    docs = doc_set()
    if not docs:
        print("docs check: docs/internal/ contains no Markdown documents", file=sys.stderr)
        return 1

    check_indexes(docs)
    links = check_links()
    code_refs = check_code_references()
    source_refs = check_source_references()
    check_structure(docs)

    for message in failures:
        print(f"docs check: {message}", file=sys.stderr)

    if failures:
        print(f"docs check: FAILED checks={len(failures)}", file=sys.stderr)
        return 1

    print(
        f"docs check ok documents={len(docs)} links={links} references={code_refs}"
        f" sources={source_refs}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
