#!/bin/sh
# Load-test the read path of the isolated Obsidian. Options go to e2e-load.py.
#
# Fills the disposable vault with generated notes; `task e2e:reset` removes them.
set -eu

. "$(dirname "$0")/e2e-env.sh"

pid=$(e2e_pid) && e2e_alive "$pid" || e2e_die "no isolated instance running; run task e2e:up first" 69

export E2E_VAULT E2E_PLUGIN_ID
exec python3 -B "$(dirname "$0")/e2e-load.py" "$@"
