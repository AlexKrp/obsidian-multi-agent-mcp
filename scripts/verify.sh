#!/bin/sh
# The full local gate. Every step is a contract, so a failure names the contract
# and points at a private log instead of dumping a transcript.
#
# ## This is the fast tier plus the slow tail
#
# `scripts/verify-commit.sh` is run first and is not repeated here. It holds the checks that cost
# about 15 seconds — the five Python contract checks and `typecheck` — and it is what the
# pre-commit hook runs on its own. Defining it there rather than copying the list is what keeps
# the two gates from drifting into disagreeing about what the contract checks are.
#
# What is added here is the expensive half: `lint`, `test`, and `build`, together around 76
# seconds. They are still enforced before every push, because `scripts/push-check.sh` runs this
# script. They are simply not run before every local commit — see `verify-commit.sh` for why,
# and for the honest cost of that trade.
set -eu

sh scripts/verify-commit.sh

# The build and test gate only exists once the plugin is scaffolded. check-contracts
# fails contract:lint if src/ exists without these scripts, so this branch cannot
# silently skip a scaffolded repository.
if [ -d src ]; then
  task lint
  task test
  task build
fi