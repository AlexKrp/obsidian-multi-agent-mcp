#!/bin/sh
# The full local gate. Every step is a contract, so a failure names the contract
# and points at a private log instead of dumping a transcript.
set -eu

task contract:lint
task docs:check
task manifest:check
task secrets:staged

# The contract gate: every route has a schema, the committed document is not stale,
# no contract broke against the baseline at HEAD, and every error code and scope it
# names exists. This subsumes `api:spec:check` — its byte comparison is check 2 of
# this run, through the same function — so running both would spend a second bundle
# and a second process to reach the same answer.
task contract:check

# The build and test gate only exists once the plugin is scaffolded. check-contracts
# fails contract:lint if src/ exists without these scripts, so this branch cannot
# silently skip a scaffolded repository.
if [ -d src ]; then
  task typecheck
  task lint
  task test
  task build
fi
