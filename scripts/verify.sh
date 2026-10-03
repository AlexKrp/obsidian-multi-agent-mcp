#!/bin/sh
# The full local gate. Every step is a contract, so a failure names the contract
# and points at a private log instead of dumping a transcript.
set -eu

task contract:lint
task docs:check
task manifest:check
task secrets:staged

# The committed contract artifact must match the routes it is generated from.
# `task contract:check` (coming with the auditor) subsumes this and adds the
# breaking-change baseline, but until that lands this is the only thing stopping a
# route being added while api/openapi.json silently goes stale.
task api:spec:check

# The build and test gate only exists once the plugin is scaffolded. check-contracts
# fails contract:lint if src/ exists without these scripts, so this branch cannot
# silently skip a scaffolded repository.
if [ -d src ]; then
  task typecheck
  task lint
  task test
  task build
fi
