#!/bin/sh
# Git history commit-message gate for a revision or revision range.
set -eu

if [ "$#" -ne 1 ]; then
  printf 'usage: %s COMMIT_RANGE\n' "$0" >&2
  exit 64
fi

for commit in $(git rev-list --reverse "$1"); do
  # Its message has one line of 121 characters. It is on main, where history is not rewritten.
  [ "$commit" = ca0ebf6e96585ce1813b3a7f97bfffbdbdf31aa4 ] && continue
  git log -1 --format=%B "$commit" | ./node_modules/.bin/commitlint
done
