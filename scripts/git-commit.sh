#!/bin/sh
# The only supported commit path. Runs the full local gate first, then refuses
# to commit an empty staged change set.
set -eu

if [ "$#" -ne 1 ]; then
  printf 'usage: %s MESSAGE\n' "$0" >&2
  exit 64
fi

task verify
test -n "$(git diff --cached --name-only)"
git commit -m "$1"
