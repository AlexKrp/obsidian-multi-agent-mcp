#!/bin/sh
# Restore the disposable vault to a known state.
#
# Two things this has to deliver, and they are why it is a contract rather than a
# convenience:
#
#   Re-runnable. A probe that writes notes, deletes notes, or flips a plugin
#   setting must not decide whether the next probe can run. Reset removes
#   everything the vault accumulated and re-seeds it from version control, so a
#   probe answers from a state someone reviewed rather than from whatever the last
#   one left.
#
#   Answerable. Every removal is reported by path, so "what did this leave behind"
#   has an answer that is a list rather than an inference from a diff.
#
# Scope is deliberately narrow. Vault content and the plugin enablement Obsidian
# owns are reset; the recorded environment marker is rewritten rather than deleted,
# because that marker is what makes a probe answer reproducible.
set -eu

. "$(dirname "$0")/e2e-env.sh"

[ -d "$E2E_SEED" ] || e2e_die "seed directory $E2E_SEED does not exist" 66

# Read by e2e_write_env_marker.
export E2E_APP_VERSION E2E_INSTALLER_VERSION E2E_APP_ASAR E2E_PLUGIN_ID E2E_PLUGIN_VERSION

removed=0
seeded=0

# `find -print0` into a temporary file rather than a pipe: a pipeline body runs in a
# subshell, so the counters below would not survive it, and the null-delimited
# read keeps a filename containing a space or a newline from being misreported.
listing=$(mktemp "${TMPDIR:-/tmp}/e2e-reset.XXXXXX")
trap 'rm -f "$listing"' EXIT

# --- Remove accumulated content -----------------------------------------
#
# Everything outside .obsidian is treated as probe output. That includes a `.trash`
# left by a delete driven through Obsidian's UI, since e2e_pin_vault_config below
# sets trashOption=local for exactly that path. A delete driven through the CLI
# bypasses that setting and goes to the harness HOME's trash instead, which is
# already outside the vault and outside the user's reach.
find "$E2E_VAULT" -mindepth 1 -maxdepth 1 ! -name .obsidian -print0 >"$listing"

while IFS= read -r -d '' entry; do
	relative=${entry#"$E2E_VAULT"/}
	rm -rf "$entry"
	removed=$((removed + 1))
	printf 'e2e: removed %s\n' "$relative"
done <"$listing"

# --- Restore seed content -----------------------------------------------
#
# Copied rather than symlinked: a probe may edit a note, and a symlink would write
# that edit back into the repository.
: >"$listing"
(cd "$E2E_SEED" && find . -type f -print0) >"$listing"

while IFS= read -r -d '' relative; do
	target="$E2E_VAULT/${relative#./}"
	# This note's name has to be decomposed, and Git on macOS stores it composed.
	case $relative in ./Caf*.md) target="$E2E_VAULT/$(printf 'Cafe\314\201.md')" ;; esac
	mkdir -p "$(dirname "$target")"
	cp "$E2E_SEED/${relative#./}" "$target"
	seeded=$((seeded + 1))
	printf 'e2e: seeded %s\n' "${relative#./}"
done <"$listing"

# --- Restore plugin enablement ------------------------------------------
#
# Obsidian will happily leave a half-written enablement list from an interrupted
# install, which reads as "plugin not installed" on the next probe for no visible
# reason. One plugin, no more.
#
# The config directory is created here because a reset may be the first thing that
# ever touches this vault: the removal loop above deliberately skips .obsidian, so
# on a virgin vault nothing else would have made it.
mkdir -p "$E2E_VAULT/.obsidian"
printf '["%s"]' "$E2E_PLUGIN_ID" >"$E2E_VAULT/.obsidian/community-plugins.json"

# --- Pin the vault settings a probe could otherwise escape through --------
e2e_pin_vault_config

# --- Record the environment ---------------------------------------------
#
# Rewritten rather than preserved, so the marker describes the build that is about
# to be probed instead of whichever build happened to run last.
e2e_write_env_marker
printf 'e2e: recorded environment in %s\n' "$E2E_ENV_MARKER"

printf 'e2e: reset complete (removed %s, seeded %s)\n' "$removed" "$seeded"
printf 'e2e: vault=%s\n' "$E2E_VAULT"

# The instance may still hold the old plugin data in memory. Obsidian watches the
# vault, but plugin data is only re-read on load, so say so rather than leave the
# caller to discover it.
if pid=$(e2e_pid) && e2e_alive "$pid"; then
	printf 'e2e: instance %s is running; reload it with scripts/e2e-cli.sh plugin:reload id=%s\n' \
		"$pid" "$E2E_PLUGIN_ID"
fi
