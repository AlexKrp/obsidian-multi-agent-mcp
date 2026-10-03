#!/bin/sh
# Shared configuration and helpers for the isolated-Obsidian harness.
#
# Sourced by the e2e-*.sh scripts; not executable on its own. Every path and
# process identity the harness relies on is resolved here so the up, cli, and
# down scripts cannot disagree about which Obsidian they are talking to.
set -eu

e2e_die() {
	printf 'e2e: %s\n' "$1" >&2
	exit "${2:-1}"
}

E2E_REPO=$(cd "$(dirname "$0")/.." && pwd)

# The plugin under test. Read from the manifest rather than repeated as a literal,
# because the vault's plugin directory is named after this id and a mismatch
# produces a plugin Obsidian silently never loads.
E2E_PLUGIN_ID=$(python3 -B -c 'import json,sys;print(json.load(open(sys.argv[1]))["id"])' \
	"$E2E_REPO/manifest.json")

E2E_OBSIDIAN_APP=${E2E_OBSIDIAN_APP:-/Applications/Obsidian.app}
E2E_OBSIDIAN_BIN="$E2E_OBSIDIAN_APP/Contents/MacOS/Obsidian"
E2E_OBSIDIAN_CLI="$E2E_OBSIDIAN_APP/Contents/MacOS/obsidian-cli"

# The disposable vault. Overridable so a throwaway copy can be used instead of
# the shared one, but it must never be the live vault: the harness is allowed to
# write to it.
#
E2E_VAULT=${E2E_VAULT:-$(cd "$E2E_REPO/.." && pwd)/test-vault}

# Checked before the path is resolved. The live vault is reached through a
# symlink, so a broken or absent link would otherwise surface as a confusing
# "does not exist" instead of the refusal that actually matters here.
case "$E2E_VAULT" in
*/vault/Obsidian | */vault/Obsidian/*)
	e2e_die "refusing to run against the live vault at $E2E_VAULT" 77
	;;
esac

# Resolved through `pwd -P` because the checks below compare this path against a
# symlinked workspace, and an unresolved path would not compare equal.
_e2e_vault_input=$E2E_VAULT
E2E_VAULT=$(cd "$E2E_VAULT" 2>/dev/null && pwd -P) ||
	e2e_die "vault $_e2e_vault_input does not exist" 66

# One directory serves as both HOME and --user-data-dir. That is deliberate: the
# app derives its CLI socket from os.homedir() and the CLI binary looks in $HOME,
# so pointing both at one directory is what guarantees `e2e-cli.sh` can only
# reach this instance. It is also the directory Electron's single-instance lock
# is keyed on, which is what keeps a second process from forwarding its arguments
# to the already-running Obsidian instead of starting one.
#
# ${TMPDIR:-/tmp} usually ends in a slash, which would double up in every message
# and in the --user-data-dir comparison.
E2E_ROOT=${E2E_ROOT:-${TMPDIR:-/tmp}/agentic-obsidian-e2e}
E2E_ROOT=${E2E_ROOT%/}
E2E_USERDATA="$E2E_ROOT/userdata"
E2E_SOCKET="$E2E_USERDATA/.obsidian-cli.sock"
E2E_LOCK="$E2E_USERDATA/SingletonLock"

# Obsidian resolves `vault=<name>` by matching the basename of a registered vault
# path, case-insensitively. The registry key itself is opaque and is not derived
# from the path in any way we can reproduce, so we mint one: it only has to be
# stable within this throwaway userData directory.
E2E_VAULT_KEY=${E2E_VAULT_KEY:-e2e0000000000001}
E2E_VAULT_NAME=$(basename "$E2E_VAULT")

# The real, already-running Obsidian's configuration directory. Read-only: the
# harness copies the downloaded app payload out of it and never writes to it.
E2E_LIVE_USERDATA=${E2E_LIVE_USERDATA:-$HOME/Library/Application Support/obsidian}

e2e_require_macos() {
	[ "$(uname -s)" = "Darwin" ] ||
		e2e_die "this harness is macOS-only: it depends on Obsidian's macOS CLI socket location" 78
	[ -x "$E2E_OBSIDIAN_BIN" ] || e2e_die "Obsidian not found at $E2E_OBSIDIAN_BIN" 66
	[ -x "$E2E_OBSIDIAN_CLI" ] || e2e_die "obsidian-cli not found at $E2E_OBSIDIAN_CLI" 66
}

# The live-vault guard above already refused the one path this harness must never
# touch, and E2E_VAULT is known to exist by this point, so there is nothing left to
# assert. Kept as a named check so the guarantee is stated where it is relied on.

# The PID of the Obsidian that owns our userData directory, taken from the
# SingletonLock symlink Electron writes there. This is how the harness identifies
# its own instance without matching on process name, which would also match the
# user's Obsidian.
e2e_pid() {
	[ -L "$E2E_LOCK" ] || return 1
	target=$(readlink "$E2E_LOCK" 2>/dev/null) || return 1
	case "$target" in
	*-[0-9]*) ;;
	*) return 1 ;;
	esac
	printf '%s\n' "${target##*-}"
}

e2e_alive() {
	pid=$1
	[ -n "$pid" ] || return 1
	kill -0 "$pid" 2>/dev/null
}

# One CLI call against the harness instance. Arguments are passed verbatim; the
# vault is always targeted explicitly so a command cannot fall back to whichever
# vault happens to be focused.
e2e_cli() {
	env HOME="$E2E_USERDATA" "$E2E_OBSIDIAN_CLI" "vault=$E2E_VAULT_NAME" "$@"
}

# Poll until the CLI answers, which means the renderer has opened the vault.
e2e_wait_cli() {
	i=0
	while [ "$i" -lt 60 ]; do
		if e2e_cli vault info=path >/dev/null 2>&1; then
			return 0
		fi
		i=$((i + 1))
		sleep 1
	done
	return 1
}

# Poll until the plugin is actually loaded, not merely listed. Both restricted mode
# and the per-vault enable-plugin flag gate loading, so a written config file is
# not evidence that the code ran.
e2e_wait_plugin_loaded() {
	i=0
	while [ "$i" -lt 30 ]; do
		if e2e_cli eval code="app.plugins.enabledPlugins.has('$E2E_PLUGIN_ID')" 2>/dev/null |
			grep -q true; then
			return 0
		fi
		i=$((i + 1))
		sleep 1
	done
	return 1
}

# Confirm a PID really is our instance before signalling it. `kill` on a stale or
# recycled PID is how a harness ends up terminating the user's Obsidian, so this
# check is not optional.
e2e_assert_our_pid() {
	pid=$1
	cmdline=$(ps -o command= -p "$pid" 2>/dev/null) ||
		e2e_die "process $pid is gone" 1
	case "$cmdline" in
	*"--user-data-dir=$E2E_USERDATA"*) return 0 ;;
	esac
	e2e_die "process $pid is not the isolated instance (no --user-data-dir=$E2E_USERDATA); refusing to signal it" 77
}
