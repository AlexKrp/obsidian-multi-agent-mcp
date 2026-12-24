#!/bin/sh
# Shared configuration, policy, and helpers for the isolated-Obsidian harness.
#
# Sourced by the e2e-*.sh scripts; not executable on its own. Every path and
# process identity the harness relies on is resolved here so the up, reset, cli,
# status, and down scripts cannot disagree about which Obsidian they are talking
# to, or which vault they are allowed to touch.
set -eu

e2e_die() {
	printf 'e2e: %s\n' "$1" >&2
	exit "${2:-1}"
}

E2E_REPO=$(cd "$(dirname "$0")/.." && pwd)

# The plugin under test, read from the manifest rather than repeated as a literal,
# because the vault's plugin directory is named after this id and a mismatch
# produces a plugin Obsidian silently never loads. Both fields in one interpreter:
# this file is sourced by every script including by the guard tests, and process
# spawns there are the dominant cost.
eval "$(python3 -B -c '
import json, shlex, sys
manifest = json.load(open(sys.argv[1]))
for field in ("id", "version"):
    print(f"E2E_PLUGIN_{field.upper()}={shlex.quote(str(manifest[field]))}")
' "$E2E_REPO/manifest.json")"

E2E_OBSIDIAN_APP=${E2E_OBSIDIAN_APP:-/Applications/Obsidian.app}
E2E_OBSIDIAN_BIN="$E2E_OBSIDIAN_APP/Contents/MacOS/Obsidian"
E2E_OBSIDIAN_CLI="$E2E_OBSIDIAN_APP/Contents/MacOS/obsidian-cli"
E2E_OBSIDIAN_PLIST="$E2E_OBSIDIAN_APP/Contents/Info.plist"

# The disposable vault. Overridable so a throwaway copy can be used instead of
# the shared one.
E2E_VAULT=${E2E_VAULT:-$(cd "$E2E_REPO/.." && pwd)/test-vault}

# The seed content a reset restores. Version-controlled so "known state" is
# reviewable in a diff rather than being whatever the folder happened to contain.
E2E_SEED="$E2E_REPO/tests/fixtures/test-vault"

# ---------------------------------------------------------------------------
# Safety policy
#
# These run at source time, before any script can act on E2E_VAULT. Every e2e
# script sources this file, so no caller can reach the vault without passing them.
#
# The harness deletes and overwrites freely, so the guard is deliberately hard to
# satisfy by accident and cheap to satisfy on purpose. It is written for the case
# where a human hands these probes to an agent: the agent picks the vault, and
# nothing else stops it picking the wrong one.
# ---------------------------------------------------------------------------

# True when any segment of the path is exactly "vault". Matched on the path as
# written AND after symlink resolution, because the workspace reaches the live
# vault through `vault/Obsidian` and a vault reached by any other route into that
# tree is still the live vault.
e2e_path_is_under_vault() {
	case "/$1/" in
	*/vault/*) return 0 ;;
	esac
	return 1
}

e2e_assert_safe_vault() {
	if e2e_path_is_under_vault "$E2E_VAULT"; then
		e2e_die "refusing to run: $E2E_VAULT is under a vault/ directory. Set E2E_VAULT to a disposable vault outside the live vault tree." 77
	fi

	# Resolved as well, because a symlink pointing into the live vault does not
	# spell "vault" in the path the caller passed.
	if [ -d "$E2E_VAULT" ]; then
		_resolved=$(cd "$E2E_VAULT" 2>/dev/null && pwd -P) || _resolved=$E2E_VAULT
		if e2e_path_is_under_vault "$_resolved"; then
			e2e_die "refusing to run: $E2E_VAULT resolves to $_resolved, which is under a vault/ directory" 77
		fi
		# The vault's own name has to say it is disposable. This is the check that
		# survives a symlink the guard above cannot see, and it is the one an agent
		# reading only the directory listing will notice.
		case "$(basename "$_resolved")" in
		*[Tt][Ee][Ss][Tt]*) ;;
		*) e2e_die "refusing to run: vault name '$(basename "$_resolved")' does not contain 'test'. Point E2E_VAULT at a directory named like test-vault." 77 ;;
		esac
		E2E_VAULT=$_resolved
	else
		# Unresolvable, so it can only be judged on the path as given. Judging the
		# name too keeps a typo from turning into an unhelpful later error.
		case "$(basename "$E2E_VAULT")" in
		*[Tt][Ee][Ss][Tt]*) ;;
		*) e2e_die "refusing to run: vault name '$(basename "$E2E_VAULT")' does not contain 'test'" 77 ;;
		esac
		_e2e_vault_input=$E2E_VAULT
		e2e_die "vault $_e2e_vault_input does not exist" 66
	fi
}

e2e_assert_safe_vault

e2e_require_macos() {
	[ "$(uname -s)" = "Darwin" ] ||
		e2e_die "this harness is macOS-only: it depends on Obsidian's macOS CLI socket location" 78
	[ -x "$E2E_OBSIDIAN_BIN" ] || e2e_die "Obsidian not found at $E2E_OBSIDIAN_BIN" 66
	[ -x "$E2E_OBSIDIAN_CLI" ] || e2e_die "obsidian-cli not found at $E2E_OBSIDIAN_CLI" 66
}

# ---------------------------------------------------------------------------
# Instance home
#
# One directory serves as both HOME and --user-data-dir. That is deliberate: the
# app derives its CLI socket from os.homedir() and the CLI binary looks in
# $HOME/.obsidian-cli.sock, so pointing both at one directory is what guarantees
# e2e_cli can only reach this instance. It is also the directory Electron's
# single-instance lock is keyed on, which is what keeps a second process from
# forwarding its arguments to an already-running Obsidian.
#
# ${TMPDIR:-/tmp} ends in a slash on macOS, which would double up in every message
# and in the --user-data-dir comparison below.
E2E_ROOT=${E2E_ROOT:-${TMPDIR:-/tmp}agentic-obsidian-e2e}
E2E_ROOT=${E2E_ROOT%/}
E2E_USERDATA="$E2E_ROOT/userdata"
E2E_SOCKET="$E2E_USERDATA/.obsidian-cli.sock"
E2E_LOCK="$E2E_USERDATA/SingletonLock"

# The recorded environment marker, written into the vault rather than the harness
# directory so it travels with the vault a probe is looking at.
E2E_ENV_MARKER="$E2E_VAULT/.obsidian/e2e-environment.json"

# Obsidian resolves `vault=<name>` by matching the basename of a registered vault
# path, case-insensitively. The registry key itself is opaque and is not derived
# from the path in any way we can reproduce, so we mint one: it only has to be
# stable within this throwaway userData directory.
E2E_VAULT_KEY=${E2E_VAULT_KEY:-e2e0000000000001}
E2E_VAULT_NAME=$(basename "$E2E_VAULT")

# The real, already-running Obsidian's configuration directory. Read-only: the
# harness copies the downloaded app payload out of it and never writes there.
E2E_LIVE_USERDATA=${E2E_LIVE_USERDATA:-$HOME/Library/Application Support/obsidian}

# ---------------------------------------------------------------------------
# Recorded environment
#
# A probe answer is only reproducible if the Obsidian that produced it is known.
# The 1.13.5 NFD regression is the reason this is recorded rather than assumed:
# the same question has different answers either side of that build.
#
# Both versions are recorded because they are not the same thing. The installer
# version ships in the bundle and gates the CLI; the app version is the payload
# downloaded into userData, and it is the code that actually runs. A machine
# where the two disagree is normal and is exactly when a bare "Obsidian 1.12.7"
# answer becomes misleading.
# ---------------------------------------------------------------------------

E2E_INSTALLER_VERSION=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' \
	"$E2E_OBSIDIAN_PLIST" 2>/dev/null || printf 'unknown')

# The newest payload is the one the app would run, so that is the one recorded.
E2E_APP_ASAR=none
E2E_APP_VERSION=unknown
_newest=$(ls -t "$E2E_LIVE_USERDATA"/obsidian-*.asar 2>/dev/null | head -n 1 || true)
if [ -n "$_newest" ] && [ -f "$_newest" ]; then
	E2E_APP_ASAR=$(basename "$_newest")
	# obsidian-1.13.7.asar -> 1.13.7
	E2E_APP_VERSION=${E2E_APP_ASAR#obsidian-}
	E2E_APP_VERSION=${E2E_APP_VERSION%.asar}
fi

# Pin the vault settings a probe would otherwise escape through.
#
# `trashOption` defaults to "system", so a delete through the UI moves notes to the
# macOS Finder trash rather than the vault. Two reasons to pin it to "local": the
# evidence stays somewhere reset can account for it, and it does not accumulate in
# the user's own trash.
#
# Scope, honestly stated: the Obsidian CLI's own `delete` command calls
# `vault.trash(file, true)` with the system flag hardcoded, so it ignores this
# setting entirely. A delete driven through `e2e-cli.sh delete` still goes to the
# system trash — but to the *harness* HOME's trash, because the isolated instance
# runs under a throwaway $HOME. It therefore does not reach the user's trash
# either. What the pin buys is correct behaviour for deletes that go through
# Obsidian's own UI and file manager, which is where an agent driving the app lands.
#
# `promptDelete` is disabled for the same reason the trust prompt had to be: it is
# a modal dialog that blocks until a human clicks it.
#
# Existing keys are preserved: this is a merge, not a replacement, because a probe
# may legitimately have set others.
e2e_pin_vault_config() {
	# The heredoc body sits flush left and the delimiter is not `<<-`, because `-`
	# strips every leading tab and would flatten the Python nesting along with the
	# script's own indentation.
	python3 -B - "$E2E_VAULT/.obsidian/app.json" <<'PY'
import json, os, sys
path = sys.argv[1]
config = {}
if os.path.exists(path):
    try:
        loaded = json.load(open(path))
    except (ValueError, OSError):
        # A truncated or hand-mangled config is replaced rather than merged: there
        # is nothing trustworthy left in it to preserve.
        loaded = None
    if isinstance(loaded, dict):
        config = loaded
config.setdefault("trashOption", "local")
config.setdefault("promptDelete", False)
os.makedirs(os.path.dirname(path), exist_ok=True)
json.dump(config, open(path, "w"), indent=2, sort_keys=True)
PY
}

# Write the marker. Called by e2e-up before launch and by e2e-reset, so the marker
# describes the build a probe is about to run against rather than the last one that
# happened to run.
e2e_write_env_marker() {
	# Flush-left body, plain `<<`, for the reason given in e2e_pin_vault_config.
	mkdir -p "$(dirname "$E2E_ENV_MARKER")"
	python3 -B - "$E2E_ENV_MARKER" <<'PY'
import json, os, sys, time
json.dump(
    {
        "schema": 1,
        "recorded_at": int(time.time()),
        "obsidian_app_version": os.environ["E2E_APP_VERSION"],
        "obsidian_installer_version": os.environ["E2E_INSTALLER_VERSION"],
        "obsidian_payload": os.environ["E2E_APP_ASAR"],
        "plugin_id": os.environ["E2E_PLUGIN_ID"],
        "plugin_version": os.environ["E2E_PLUGIN_VERSION"],
        "platform": "darwin",
    },
    open(sys.argv[1], "w"),
    indent=2,
    sort_keys=True,
)
PY
}

# ---------------------------------------------------------------------------
# Process identity
# ---------------------------------------------------------------------------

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
		# The answer, not the exit status: the CLI exits 0 while it still reports the
		# command as unknown during startup.
		if [ "$(e2e_cli vault info=path 2>/dev/null)" = "$E2E_VAULT" ]; then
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
