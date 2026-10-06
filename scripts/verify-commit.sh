#!/bin/sh
# The fast gate: what every commit is checked against.
#
# ## Why this exists separately from verify.sh
#
# `task verify` runs everything, and it takes about 91 seconds — of which `lint`, `test`, and
# `build` are roughly 76. Running all of it before every commit makes atomic commits expensive,
# and "I will batch four changes into one commit to avoid the wait" is a real and predictable
# consequence: it produces larger commits, which are harder to review and harder to revert.
#
# So the gate is split by *cost*, not by importance:
#
# - **Here, in the pre-commit hook:** the checks that cost ~15 seconds in total. The five Python
#   contract checks are ~4s combined, and `typecheck` is ~11s.
# - **In `verify.sh`, still enforced before every push:** `lint`, `test`, and `build`. The
#   pre-push hook already runs `task verify` through `scripts/push-check.sh`, so nothing stops
#   being enforced — it stops being enforced *per commit* rather than *per publication*.
#
# The honest cost of that trade: after committing, code can sit in a branch failing lint, tests,
# or the build, and you find out at push. `task verify` is one command when you want the whole
# gate before committing instead.
#
# ## Why `typecheck` is in the fast tier and not the slow one
#
# Because it is the cheapest guard against the failure this repository already paid for. The
# audit of the reference project lists as release-gate failure #1 that it had **no `typecheck`
# script at all**, so ten type errors shipped silently — esbuild transpiles regardless of types,
# which means nothing else in the pipeline would have caught them. `build` also runs
# `tsc --noEmit`, but `build` is now in the slow tier, so without this line a commit could
# record code that does not typecheck and nothing would notice until push.
#
# ## This file is included by verify.sh, not duplicated beside it
#
# `verify.sh` runs this script and then adds the slow tail. The fast tier is therefore defined
# exactly once, so the two gates cannot drift into disagreeing about what "the contract checks"
# means — which is the failure mode of every two-list arrangement, and the reason this is a
# script call rather than a second block of task names.
set -eu

task contract:lint
task docs:check
task manifest:check
task secrets:staged

# The structure gate. In the fast tier because it costs milliseconds — it is pure
# standard-library Python over the source tree — and because a layering violation
# is cheap to introduce and expensive to find later. An import that reaches from
# core/ into adapters/ typechecks perfectly and passes every test; nothing else in
# this gate would notice.
if [ -d src ]; then
  task architecture:spec:check
fi

# The contract gate: every route has a schema, the committed document is not stale,
# no contract broke against the baseline at HEAD, and every error code and scope it
# names exists. This subsumes `api:spec:check` — its byte comparison is check 2 of
# this run, through the same function — so running both would spend a second bundle
# and a second process to reach the same answer.
task contract:check

# The type gate. Only exists once the plugin is scaffolded; check-contracts fails
# contract:lint if src/ exists without it, so this branch cannot silently skip a
# scaffolded repository.
if [ -d src ]; then
  task typecheck
fi