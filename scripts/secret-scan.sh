#!/bin/sh
# Conservative, dependency-free secret scan over added lines.
#
#   secret-scan.sh staged   -> added lines of the staged diff
#   secret-scan.sh history  -> added lines of every non-merge commit patch
#
# Only obvious provider token formats and PEM private-key headers are matched.
# Matched text is never printed: the report contains pattern labels and counts
# only, so a leaked value can never reach agent context, CI logs, or a commit.
set -eu

usage() {
  printf 'usage: %s staged|history\n' "$0" >&2
  exit 64
}

if [ "$#" -ne 1 ]; then
  usage
fi

mode=$1
case "$mode" in
  staged | history) ;;
  *) usage ;;
esac

umask 077
work_dir=${CONTRACT_LOG_DIR:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}}
if [ "$work_dir" != / ]; then
  work_dir=${work_dir%/}
fi
additions=$(mktemp "$work_dir/agentic-secrets.XXXXXXXX") || exit 73
trap 'rm -f "$additions"' EXIT INT TERM

# Keep only added lines. This scanner necessarily embeds the patterns it looks
# for, so its own diffs are skipped no matter where the file lives.
filter_additions() {
  awk '
    /^diff --git / { suppress = 0; next }
    /^\+\+\+ / {
      path = substr($0, 5)
      sub(/^b\//, "", path)
      n = split(path, parts, "/")
      suppress = (parts[n] == "secret-scan.sh")
      next
    }
    /^\+/ { if (!suppress) print }
  '
}

case "$mode" in
  staged)
    git diff --cached --no-color --unified=0 --diff-filter=ACMR |
      filter_additions >"$additions"
    ;;
  history)
    # A repository without any commit has no history to scan.
    if ! git rev-parse --verify HEAD >/dev/null 2>&1; then
      exit 0
    fi
    git log --all --no-color --no-merges --unified=0 -p |
      filter_additions >"$additions"
    ;;
esac

if [ ! -s "$additions" ]; then
  exit 0
fi

# High-signal provider token formats and private-key headers only. Patterns are
# read one per line so that they may contain spaces, and every grep invocation
# passes -e so a leading "-" is never taken as an option. Bare "sk-..." and
# generic "api_key = ..." shapes are deliberately excluded: they match ordinary
# placeholders and example values far more often than real credentials.
status=0
while IFS= read -r entry; do
  [ -n "$entry" ] || continue
  label=${entry%%=*}
  expression=${entry#*=}
  # grep -c exits 1 on a zero count, which is not a failure here.
  count=$(grep -Ec -e "$expression" "$additions" || true)
  if [ "$count" -gt 0 ]; then
    printf 'match pattern=%s count=%s\n' "$label" "$count" >&2
    status=1
  fi
done <<'PATTERNS'
private-key=-----BEGIN [A-Z ]*PRIVATE KEY-----
github-token=(gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,})
slack-token=xox[abprs]-[A-Za-z0-9-]{10,}
gitlab-token=glpat-[A-Za-z0-9_-]{20,}
aws-access-key-id=AKIA[0-9A-Z]{16}
google-api-key=AIza[0-9A-Za-z_-]{35}
anthropic-api-key=sk-ant-[A-Za-z0-9_-]{20,}
PATTERNS

if [ "$status" -ne 0 ]; then
  printf 'obvious secret patterns detected in %s additions; values withheld\n' \
    "$mode" >&2
fi

exit "$status"
