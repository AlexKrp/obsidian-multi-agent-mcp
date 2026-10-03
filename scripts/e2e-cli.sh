#!/bin/sh
# Run an Obsidian CLI command against the isolated harness instance.
#
# Every command goes through $HOME pointing at the harness userData directory,
# which is the only reason the CLI can reach that instance rather than the
# user's already-running Obsidian. Use this instead of calling obsidian-cli
# directly, so a command cannot accidentally be aimed at the wrong process.
set -eu

. "$(dirname "$0")/e2e-env.sh"

[ "$#" -gt 0 ] || e2e_die "usage: $0 COMMAND [ARG...]" 64

pid=$(e2e_pid) || e2e_die "no isolated instance found; run scripts/e2e-up.sh first" 69
e2e_alive "$pid" || e2e_die "isolated instance (pid $pid) is not running" 69

# e2e_cli targets the harness vault explicitly. Without that the CLI falls back to
# the most recently focused vault, which inside a fresh instance happens to be
# right but is not something to leave to chance.
e2e_cli "$@"
