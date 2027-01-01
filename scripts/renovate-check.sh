#!/bin/sh
# Runs Renovate on this checkout without changing anything, and fails when Renovate could not do its work.
# Needs Node 24 or newer and the network, so it runs in CI and not in `task verify`.
set -eu

RENOVATE_VERSION=45.61.0

log=$(mktemp "${TMPDIR:-/tmp}/renovate-check.XXXXXXXX")
trap 'rm -f "$log"' EXIT INT TERM

renovate() { npx --yes --package "renovate@$RENOVATE_VERSION" -- "$@"; }

renovate renovate-config-validator --strict renovate.json
LOG_FORMAT=json LOG_LEVEL=info renovate renovate --platform=local --dry-run=extract >"$log" 2>&1 || {
  cat "$log"
  exit 1
}
cat "$log"

# Renovate exits 0 even when it gave up on the repository, so look for the work itself and for errors (level 50 and up).
if ! grep -q '"msg":"Dependency extraction complete"' "$log" || grep -qE '"level":[56]0' "$log"; then
  echo 'Renovate did not read the dependencies; the reason is in the lines above' >&2
  exit 1
fi
