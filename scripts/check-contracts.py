#!/usr/bin/env python3
"""Check the repository contract surface: hooks, scripts, Taskfile, and wiring.

Standard library only. This is the structural gate behind ``task contract:lint``.
It exists so the contract surface cannot quietly rot: a renamed task, a hook that
stopped delegating, a skill added without a table entry, or a scaffolded ``src/``
without the build and test contracts all fail here instead of at release time.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

SHELL_TARGETS = (
    ".githooks/pre-commit",
    ".githooks/pre-push",
    ".husky/commit-msg",
    ".husky/pre-commit",
    ".husky/pre-push",
    "scripts/contract-output.sh",
    "scripts/verify.sh",
    "scripts/git-commit.sh",
    "scripts/git-stage.sh",
    "scripts/commit-history.sh",
    "scripts/push-check.sh",
    "scripts/renovate-check.sh",
    # The integration harness. These are not part of `verify` — they launch a GUI
    # application — but they are part of the promised surface, and they carry the
    # vault safety guard, so a syntax error or a lost executable bit has to fail
    # the gate rather than surface on someone's machine mid-probe.
    "scripts/e2e-env.sh",
    "scripts/e2e-up.sh",
    "scripts/e2e-down.sh",
    "scripts/e2e-cli.sh",
    "scripts/e2e-status.sh",
    "scripts/e2e-reset.sh",
    "scripts/e2e-check.sh",
    "scripts/e2e-load.sh",
    "scripts/e2e-eval.sh",
)

PYTHON_TARGETS = (
    "scripts/check-contracts.py",
    "scripts/check-docs.py",
    "scripts/check-manifest.py",
    "scripts/check-boundaries.py",
    "scripts/e2e-check.py",
    "scripts/e2e-load.py",
    "scripts/e2e-eval.py",
)

# Contracts the repository promises regardless of build phase.
REQUIRED_TASKS = (
    "contracts:list",
    "hooks:install",
    "deps:node",
    "deps:add",
    "deps:add-dev",
    "deps:update",
    "version:bump",
    "release",
    "docs:check",
    "manifest:check",
    "contract:lint",
    # The contract generator. Pinned because the staleness check is the only thing
    # keeping api/openapi.json honest, and a silently missing regeneration command
    # is exactly how the committed artifact starts drifting from the routes.
    "api:spec",
    "api:spec:check",
    # The structure generator. Pinned for the same reason and for one more: the
    # layering invariants in docs/internal/architecture.md are enforced by this gate and by
    # nothing else, so removing it would leave the architecture described in prose
    # and checked by no one — which is how the source layout went stale while every
    # cited path still resolved.
    "architecture:spec",
    "architecture:spec:check",
    # The contract auditor. Pinned because priority 1 of this repository is durable
    # contracts, and this is the gate that makes it true rather than aspirational: it
    # is what refuses a route without a schema, a stale document, a breaking change,
    # an unknown error code, and an unknown scope. A gate nobody runs is a
    # preference, so the contract itself is promised here — removing it silently
    # would leave nothing failing while the document drifted from the routes.
    "contract:check",
    "secrets:staged",
    "secrets:history",
    "renovate:check",
    "verify",
    # The fast gate the pre-commit hook runs. Pinned because the hook is the only thing
    # standing between a commit and a contract that does not typecheck — the reference
    # project's release-gate failure #1 was a missing typecheck, and ten type errors shipped
    # silently because esbuild transpiles regardless. Removing this contract while the hook
    # still called it would fail the hook rather than silently skipping the gate.
    "verify:commit",
    "git:stage",
    "git:stage-paths",
    "git:commit",
    "git:push",
    "commit:check",
    "commit:range",
    "commit:history",
    "commit:title",
    "push:check",
    "dev",
    # The isolated-Obsidian harness. Pinned because the E2E work depends on it and
    # because a probe handed to an agent is only as safe as its vault guard; a
    # silent removal would leave that guard unguarded with nothing failing.
    "e2e:up",
    "e2e:down",
    "e2e:status",
    "e2e:reset",
    "e2e:check",
    "e2e:load",
    "e2e:eval",
)

# Contracts that only make sense once src/ exists.
SCAFFOLD_TASKS = ("typecheck", "lint", "test", "build")

REQUIRED_SCRIPTS = ("prepare", "lint:commit")

REQUIRED_DEV_DEPS = (
    "@commitlint/cli",
    "@commitlint/config-conventional",
    "husky",
)

COMMITLINT_CONFIGS = ("commitlint.config.cjs", "commitlint.config.js")

# Only the commit wrapper may invoke `git commit`, and never with a bypass flag.
COMMIT_INVOKERS = ("scripts/git-commit.sh",)

failures: list[str] = []


def fail(message: str) -> None:
    failures.append(message)


def read(relative: str) -> str:
    return (ROOT / relative).read_text(encoding="utf-8")


def check_shell() -> int:
    for target in SHELL_TARGETS:
        path = ROOT / target
        if not path.is_file():
            fail(f"missing {target}")
            continue
        if not path.stat().st_mode & 0o111:
            fail(f"{target} is not executable")
            continue
        result = subprocess.run(
            ["sh", "-n", target], cwd=ROOT, capture_output=True, text=True
        )
        if result.returncode != 0:
            fail(f"{target} has a shell syntax error: {result.stderr.strip()}")
    return len(SHELL_TARGETS)


def check_python() -> int:
    for target in PYTHON_TARGETS:
        path = ROOT / target
        if not path.is_file():
            fail(f"missing {target}")
            continue
        if not path.stat().st_mode & 0o111:
            fail(f"{target} is not executable")
            continue
        result = subprocess.run(
            [sys.executable, "-m", "py_compile", target],
            cwd=ROOT,
            capture_output=True,
            text=True,
        )
        if result.returncode != 0:
            fail(f"{target} does not compile: {result.stderr.strip()}")
    return len(PYTHON_TARGETS)


def task_names() -> set[str]:
    names: set[str] = set()
    for line in read("Taskfile.yml").splitlines():
        match = re.match(r"^  ([a-z][a-z0-9:_-]*):\s*(#.*)?$", line)
        if match:
            names.add(match.group(1))
    return names


def check_taskfile() -> int:
    if not (ROOT / "Taskfile.yml").is_file():
        fail("missing Taskfile.yml")
        return 0
    names = task_names()
    for required in REQUIRED_TASKS:
        if required not in names:
            fail(f"Taskfile.yml does not define the {required!r} contract")
    return len(names)


def check_runtime_dependencies(runtime: dict[str, str]) -> None:
    """A runtime dependency is a product decision, so it must be a recorded one.

    The contract tooling itself stays standard-library only, which is why the
    checker files have no runtime dependency of their own. A plugin that pulls in
    a framework is a different matter: the choice belongs in
    docs/internal/open-decisions.md, and this is the gate that says so. The match is
    exact, not a prefix — the lookarounds stop ``hono`` being satisfied by
    ``@hono/zod-openapi`` and ``zod`` being satisfied by ``zod-openapi``, so a
    substring hit cannot stand in for a decision nobody made.
    """
    if not runtime:
        return
    decisions = ROOT / "docs" / "internal" / "open-decisions.md"
    if not decisions.is_file():
        fail(
            "missing docs/internal/open-decisions.md; a runtime dependency must be recorded "
            "there and cannot be checked without it"
        )
        return
    text = decisions.read_text(encoding="utf-8")
    for name in sorted(runtime):
        if not re.search(rf"(?<![\w@/.-]){re.escape(name)}(?![\w/.-])", text):
            fail(
                f"package.json declares the runtime dependency {name!r}, which is not "
                "recorded in docs/internal/open-decisions.md; a runtime dependency is a product "
                "decision, so record it there first"
            )


def check_package() -> int:
    path = ROOT / "package.json"
    if not path.is_file():
        fail("missing package.json")
        return 0
    package = json.loads(path.read_text(encoding="utf-8"))

    scripts = package.get("scripts", {})
    for required in REQUIRED_SCRIPTS:
        if required not in scripts:
            fail(f"package.json is missing the {required!r} script")

    dev_deps = package.get("devDependencies", {})
    for required in REQUIRED_DEV_DEPS:
        if required not in dev_deps:
            fail(f"package.json is missing the {required!r} dev dependency")

    runtime = package.get("dependencies", {})
    check_runtime_dependencies(runtime)

    if not any((ROOT / name).is_file() for name in COMMITLINT_CONFIGS):
        fail("no commitlint config found at the repository root")

    return len(runtime)


def check_hook_delegation() -> None:
    """Hooks stay thin: Husky delegates, .githooks calls contracts, nobody bypasses."""
    for name in (".husky/pre-commit", ".husky/pre-push"):
        if not (ROOT / name).is_file():
            continue
        text = read(name)
        if ".githooks/" not in text:
            fail(f"{name} must delegate to its .githooks implementation")

    commit_msg = read(".husky/commit-msg")
    if "task commit:check" not in commit_msg:
        fail(".husky/commit-msg must delegate to the commit:check contract")

    pre_commit = read(".githooks/pre-commit")
    # `verify:commit`, and specifically that — not "task verify". The fast gate's name contains
    # the full gate's name as a substring, so a plain `"task verify" in pre_commit` test would
    # keep passing after the split and would no longer be checking anything. The gate has to
    # assert the contract the hook is actually supposed to run.
    if "task verify:commit" not in pre_commit:
        fail(".githooks/pre-commit must run the verify:commit contract")
    if "secrets:staged" not in pre_commit:
        fail(".githooks/pre-commit must run the secrets:staged contract")

    # The split is only sound while the expensive half is still enforced somewhere. The pre-push
    # hook reaches it through `push:check`, so the guarantee to hold is that `push:check` runs
    # the full `verify`. Without this, deleting that one line would quietly move `lint`, `test`,
    # and `build` from "before every commit" to "never", and every contract would still pass.
    push_check = read("scripts/push-check.sh")
    if "task verify" not in push_check:
        fail(
            "scripts/push-check.sh must run the full verify contract; it is the only thing "
            "enforcing lint, test, and build since the pre-commit hook moved to verify:commit"
        )

    pre_push = read(".githooks/pre-push")
    if "push:check" not in pre_push:
        fail(".githooks/pre-push must run the push:check contract")
    if "secrets:history" not in pre_push:
        fail(".githooks/pre-push must run the secrets:history contract")

    for target in SHELL_TARGETS:
        if not (ROOT / target).is_file():
            continue
        text = read(target)
        if "--no-verify" in text:
            fail(f"{target} must never bypass a Git hook")
        if "npm " in text:
            fail(f"{target} must reach npm through a Task contract, not directly")
        invokes_commit = bool(re.search(r"git commit", text))
        if invokes_commit and target not in COMMIT_INVOKERS:
            fail(f"{target} must not invoke 'git commit' directly")


def check_skills() -> int:
    """Every skill directory is a real skill, and AGENTS.md lists it."""
    skills_dir = ROOT / ".agent" / "skills"
    if not skills_dir.is_dir():
        fail("missing .agent/skills")
        return 0

    directories = sorted(p for p in skills_dir.iterdir() if p.is_dir())
    for directory in directories:
        skill = directory / "SKILL.md"
        if not skill.is_file():
            fail(f"{directory.name} has no SKILL.md")
            continue
        match = re.search(r"^name:\s*(\S+)\s*$", skill.read_text(encoding="utf-8"), re.M)
        if not match:
            fail(f"{directory.name} has no 'name:' in its SKILL.md frontmatter")
            continue
        if match.group(1) != directory.name:
            fail(
                f"{directory.name} declares name {match.group(1)!r}; "
                "the frontmatter name must match the directory"
            )

    agents = read("AGENTS.md")
    block = re.search(r"<available_skills>(.*?)</available_skills>", agents, re.S)
    if not block:
        fail("AGENTS.md has no <available_skills> table")
        return len(directories)
    listed = set(re.findall(r"<name>([^<]+)</name>", block.group(1)))

    for directory in directories:
        if directory.name not in listed:
            fail(
                f"AGENTS.md does not list the {directory.name!r} skill; "
                "regenerate the skills table"
            )
    for name in sorted(listed - {d.name for d in directories}):
        fail(f"AGENTS.md lists a {name!r} skill that has no directory")

    return len(directories)


MOCK_HARNESS = "tests/mocks/obsidian.ts"

# Any import specifier that reaches the harness, with or without the extension
# module resolution supplies. Matched loosely on purpose: the rule is about the
# harness being reached at all, not about how the import was spelled.
MOCK_HARNESS_IMPORT = re.compile(r"""['"][^'"]*mocks/obsidian(?:\.js|\.ts)?['"]""")


def check_mock_harness() -> bool:
    """The mock harness must be imported by a test, or it is decoration.

    docs/internal/testing.md promises that route and tool tests run against a mock ``App``
    and that ``task contract:lint`` enforces the harness being imported. The
    reference project shipped a complete, working mock that no test ever imported
    while every route went untested, which is worse than shipping none: it reads
    as coverage. So a harness nothing imports fails the gate here rather than
    sitting in the tree being admired.

    An absent harness is not a failure. There is nothing to enforce until one
    exists, and the repository is built in stages.
    """
    if not (ROOT / MOCK_HARNESS).is_file():
        return False

    tests = ROOT / "tests"
    imported = tests.is_dir() and any(
        MOCK_HARNESS_IMPORT.search(test.read_text(encoding="utf-8"))
        for test in sorted(tests.rglob("*.test.ts"))
    )
    if not imported:
        fail(
            f"{MOCK_HARNESS} exists but no tests/**/*.test.ts imports it; an "
            "unimported mock harness reads as coverage it does not provide"
        )
    return imported


def check_phase() -> str:
    """Report the build phase and hold a scaffolded repository to the build gate."""
    scaffolded = (ROOT / "src").is_dir()
    if not scaffolded:
        return "absent"

    # The files Obsidian and the toolchain both need. check-manifest.py validates
    # the manifest's contents; this only asserts the toolchain is complete.
    for required in ("manifest.json", "versions.json", "styles.css", "esbuild.config.mjs", "tsconfig.json"):
        if not (ROOT / required).is_file():
            fail(f"src/ exists but {required} is missing")

    package = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    scripts = package.get("scripts", {})
    for name in SCAFFOLD_TASKS:
        if name not in scripts:
            fail(f"src/ exists but package.json is missing the {name!r} script")

    names = task_names()
    for name in SCAFFOLD_TASKS:
        if name not in names:
            fail(f"src/ exists but Taskfile.yml does not define {name!r}")
    if "check" not in names:
        fail("src/ exists but Taskfile.yml does not define the 'check' contract")

    return "present"


def main() -> int:
    shell = check_shell()
    python = check_python()
    tasks = check_taskfile()
    runtime = check_package()
    check_hook_delegation()
    skills = check_skills()
    harness = check_mock_harness()
    phase = check_phase()

    for message in failures:
        print(f"contract lint: {message}", file=sys.stderr)

    if failures:
        print(
            f"contract lint: FAILED checks={len(failures)} "
            f"shell={shell} python={python} tasks={tasks} skills={skills} "
            f"runtime={runtime} harness={'used' if harness else 'absent'}",
            file=sys.stderr,
        )
        return 1

    print(
        f"contract lint ok shell={shell} python={python} "
        f"tasks={tasks} skills={skills} runtime={runtime} "
        f"harness={'used' if harness else 'absent'} scaffold={phase}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
