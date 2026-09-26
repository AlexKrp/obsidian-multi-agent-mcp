#!/bin/sh
# Keep command output out of agent context while preserving diagnostics.
set -u

if [ "$#" -lt 2 ]; then
  printf 'usage: %s LABEL COMMAND [ARG...]\n' "$0" >&2
  exit 64
fi

label=$1
shift
if [ "${1:-}" = "--" ]; then
  shift
fi
if [ "$#" -eq 0 ]; then
  printf 'usage: %s LABEL COMMAND [ARG...]\n' "$0" >&2
  exit 64
fi

umask 077
log_dir=${CONTRACT_LOG_DIR:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}}
if [ "$log_dir" != / ]; then
  log_dir=${log_dir%/}
fi
if ! log_file=$(mktemp "$log_dir/agentic-contract.XXXXXXXX"); then
  printf 'FAIL %s exit=73 log=unavailable\n' "$label" >&2
  exit 73
fi

if "$@" >"$log_file" 2>&1; then
  printf 'PASS %s log=%s\n' "$label" "$log_file"
else
  status=$?
  printf 'FAIL %s exit=%s log=%s\n' "$label" "$status" "$log_file" >&2
  exit "$status"
fi
