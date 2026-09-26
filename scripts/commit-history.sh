#!/bin/sh
# Git history commit-message gate for a revision or revision range.
set -eu

if [ "$#" -ne 1 ]; then
  printf 'usage: %s COMMIT_RANGE\n' "$0" >&2
  exit 64
fi

for commit in $(git rev-list --reverse "$1"); do
  git log -1 --format=%B "$commit" | ./node_modules/.bin/commitlint
done
