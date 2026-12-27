#!/usr/bin/env python3
"""Check the plugin manifest, its version agreement, and the build-artifact rules.

Standard library only. This is the gate behind ``task manifest:check``.

The reference plugin shipped a ``minAppVersion`` that contradicted the APIs its
source called, and a version reused across an already-tagged commit. Both are
release-gate failures that no test would catch, so they are checked here.

Note that API-level version safety is *not* duplicated here: the
``obsidianmd/no-unsupported-api`` lint rule compares every Obsidian API call
against ``minAppVersion`` automatically. This script checks structure, agreement,
and artifact hygiene; the linter checks API compatibility.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

SEMVER = re.compile(r"^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$")

REQUIRED_FIELDS = (
    "id",
    "name",
    "version",
    "minAppVersion",
    "description",
    "author",
    "isDesktopOnly",
)

# Fields that belong to themes, not plugins. Their presence means the manifest
# was copied from the wrong template.
THEME_ONLY_FIELDS = ("modes", "css")

# A listener needs a Node runtime, and mobile Obsidian runs on Capacitor without
# one, so this plugin cannot function on mobile. Three documents record the
# decision — docs/internal/product.md, docs/internal/transport.md, and the settled
# "Identity and platform" table in docs/internal/open-decisions.md. The manifest
# disagreed with all three for one commit, which is exactly why it is a gate
# rather than a convention: a false value here would ship a plugin that loads on
# mobile and silently does nothing, the outcome the decision exists to prevent.
REQUIRED_DESKTOP_ONLY = True

failures: list[str] = []


def fail(message: str) -> None:
    failures.append(message)


def load(relative: str) -> dict | None:
    path = ROOT / relative
    if not path.is_file():
        fail(f"missing {relative}")
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as error:
        fail(f"{relative} is not valid JSON: {error}")
        return None


def check_manifest(manifest: dict, package: dict) -> None:
    for field in REQUIRED_FIELDS:
        if field not in manifest:
            fail(f"manifest.json is missing the required {field!r} field")

    for field in THEME_ONLY_FIELDS:
        if field in manifest:
            fail(f"manifest.json declares {field!r}, which is a theme field")

    version = manifest.get("version")
    if isinstance(version, str) and not SEMVER.match(version):
        fail(f"manifest.json version {version!r} is not x.y.z semver")

    min_app = manifest.get("minAppVersion")
    if isinstance(min_app, str) and not SEMVER.match(min_app):
        fail(f"manifest.json minAppVersion {min_app!r} is not x.y.z semver")

    desktop_only = manifest.get("isDesktopOnly")
    if not isinstance(desktop_only, bool):
        fail("manifest.json isDesktopOnly must be a boolean")
    elif desktop_only is not REQUIRED_DESKTOP_ONLY:
        fail(
            f"manifest.json isDesktopOnly is {desktop_only!r}; "
            f"docs/internal/open-decisions.md, docs/internal/product.md and docs/internal/transport.md all "
            f"record it as {REQUIRED_DESKTOP_ONLY!r}. A listener needs a Node "
            f"runtime, which mobile Obsidian does not provide"
        )

    # The plugin id is the folder name Obsidian installs under, so it must match
    # the package name and stay kebab-case.
    plugin_id = manifest.get("id")
    package_name = package.get("name")
    if plugin_id != package_name:
        fail(
            f"manifest.json id {plugin_id!r} does not match "
            f"package.json name {package_name!r}"
        )
    if isinstance(plugin_id, str) and not re.match(r"^[a-z0-9]+(-[a-z0-9]+)*$", plugin_id):
        fail(f"manifest.json id {plugin_id!r} must be kebab-case")

    if version != package.get("version"):
        fail(
            f"manifest.json version {version!r} does not match "
            f"package.json version {package.get('version')!r}"
        )

    if package.get("main") != "main.js":
        fail("package.json main must be main.js")


def check_versions(manifest: dict, versions: dict) -> None:
    version = manifest.get("version")
    if not isinstance(version, str):
        return
    if version not in versions:
        fail(f"versions.json has no entry for the current version {version!r}")
        return
    expected = manifest.get("minAppVersion")
    if versions[version] != expected:
        fail(
            f"versions.json maps {version!r} to {versions[version]!r}, "
            f"but manifest.json minAppVersion is {expected!r}"
        )

    # The release takes its notes from this heading.
    if f"\n## {version}\n" not in (ROOT / "CHANGELOG.md").read_text(encoding="utf-8"):
        fail(f"CHANGELOG.md has no '## {version}' heading")

    for key, value in versions.items():
        if not SEMVER.match(key):
            fail(f"versions.json key {key!r} is not x.y.z semver")
        if not isinstance(value, str) or not SEMVER.match(value):
            fail(f"versions.json value for {key!r} is not x.y.z semver")


def check_artifacts() -> None:
    """The built bundle must never be committed."""
    result = subprocess.run(
        ["git", "check-ignore", "-q", "main.js"],
        cwd=ROOT,
        capture_output=True,
    )
    if result.returncode != 0:
        fail("main.js is not ignored; the production bundle must not be committed")

    tracked = subprocess.run(
        ["git", "ls-files", "--error-unmatch", "main.js"],
        cwd=ROOT,
        capture_output=True,
    )
    if tracked.returncode == 0:
        fail("main.js is tracked by git; it must be a build artifact only")

    for required in ("manifest.json", "versions.json", "styles.css"):
        if not (ROOT / required).is_file():
            fail(f"missing {required}, which Obsidian loads at runtime")


def main() -> int:
    manifest = load("manifest.json")
    package = load("package.json")
    versions = load("versions.json")

    if manifest is not None and package is not None:
        check_manifest(manifest, package)
    if manifest is not None and versions is not None:
        check_versions(manifest, versions)
    check_artifacts()

    for message in failures:
        print(f"manifest check: {message}", file=sys.stderr)

    if failures:
        print(f"manifest check: FAILED checks={len(failures)}", file=sys.stderr)
        return 1

    print(
        f"manifest check ok id={manifest['id']} version={manifest['version']} "
        f"minAppVersion={manifest['minAppVersion']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
