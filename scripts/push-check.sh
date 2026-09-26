#!/bin/sh
# Check every outgoing commit message and the contracts its diff can affect.
set -eu

if [ "$#" -ne 2 ]; then
  printf 'usage: %s LOCAL_SHA REMOTE_SHA\n' "$0" >&2
  exit 64
fi

local_sha=$1
remote_sha=$2
zero_sha=0000000000000000000000000000000000000000

# A deleted remote ref has nothing outgoing to check.
if [ "$local_sha" = "$zero_sha" ]; then
  exit 0
fi

# A brand-new remote ref means every commit is outgoing.
if [ "$remote_sha" = "$zero_sha" ]; then
  task commit:history COMMIT_RANGE="$local_sha"
  task verify
else
  task commit:history COMMIT_RANGE="$remote_sha..$local_sha"
  task verify
fi
