#!/bin/sh
# Stage either the whole tree or one named set of paths.
#
# `git add --all` is right when the tree holds a single change and wrong when it
# does not: an agent working several files at once, or a maintainer reviewing one
# change while unrelated work is in flight, needs to commit a path set without
# sweeping the rest of the tree into the commit.
set -eu

# The Task contract passes its PATHS variable as a single argument, so a
# space-separated list arrives here as one string. Split it deliberately, with
# globbing disabled so a path containing a wildcard is not expanded.
if [ "$#" -eq 1 ]; then
	set -f
	# shellcheck disable=SC2086
	set -- $1
	set +f
elif [ "$#" -gt 1 ]; then
	set -- "$@"
else
	exec git add --all
fi

if [ "$#" -eq 0 ]; then
	exec git add --all
fi

for path in "$@"; do
	git add -- "$path"
done