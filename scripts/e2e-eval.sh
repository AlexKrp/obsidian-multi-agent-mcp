#!/bin/sh
# Compare the older API and MCP server with this plugin, on the same notes. Options go to e2e-eval.py.
#
# Fills the disposable vault with generated notes, and removes them at the end.
set -eu

. "$(dirname "$0")/e2e-env.sh"

pid=$(e2e_pid) && e2e_alive "$pid" || e2e_die "no isolated instance running; run task e2e:up first" 69

export E2E_VAULT E2E_PLUGIN_ID
exec python3 -B "$(dirname "$0")/e2e-eval.py" "$@"
