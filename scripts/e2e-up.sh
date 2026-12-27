#!/bin/sh
# Bring up an isolated Obsidian running the plugin under test.
#
# Starts a second Obsidian process against a throwaway HOME and --user-data-dir,
# with the disposable vault registered and marked open. Nothing in the user's
# Obsidian configuration is read for writing or modified; the running instance is
# left alone.
set -eu

. "$(dirname "$0")/e2e-env.sh"

e2e_require_macos

if pid=$(e2e_pid) && e2e_alive "$pid"; then
	printf 'e2e: already running (pid %s); run scripts/e2e-down.sh first\n' "$pid"
	exit 0
fi

command -v task >/dev/null 2>&1 || e2e_die "task is not on PATH" 127

# The bundle has to exist before Obsidian scans for plugins, or the first launch
# registers a manifest it cannot find and the plugin stays unloaded until a
# restart. Build first, then link, then launch.
task --silent build >/dev/null || e2e_die "build failed" 1

# Install by symlink, not copy: a rebuild is then visible to the next
# `plugin:reload` without re-running this script.
plugin_dir="$E2E_VAULT/.obsidian/plugins/$E2E_PLUGIN_ID"
mkdir -p "$plugin_dir"
for file in main.js manifest.json styles.css; do
	[ -f "$E2E_REPO/$file" ] || e2e_die "$file is missing; build produced nothing" 1
	ln -sf "$E2E_REPO/$file" "$plugin_dir/$file"
done

# Restricted mode is keyed on a per-vault localStorage flag, so a vault opened for
# the first time blocks community plugins from loading at all. Disabling it is
# required before the plugin can be enabled; see docs/internal/testing.md.
printf '["%s"]' "$E2E_PLUGIN_ID" >"$E2E_VAULT/.obsidian/community-plugins.json"

# Keep a delete probe's evidence inside the vault and off the delete-confirmation
# dialog, so neither escapes into the user's trash or blocks on a modal.
e2e_pin_vault_config

# Read by e2e_write_env_marker.
export E2E_APP_VERSION E2E_INSTALLER_VERSION E2E_APP_ASAR E2E_PLUGIN_ID E2E_PLUGIN_VERSION

# Record the build before launching, so the marker describes what is about to run
# rather than what ran last. A probe answer is only reproducible against a known
# Obsidian version.
e2e_write_env_marker

# Seed the instance home. Obsidian downloads its app payload into userData on
# first run, so a fresh directory would pull ~25 MB over the network; copying the
# one the user's install already has keeps the harness offline and fast.
mkdir -p "$E2E_USERDATA"
if [ "$E2E_APP_VERSION" = unknown ]; then
	printf 'e2e: warning: no obsidian-*.asar in %s; first launch may download it\n' \
		"$E2E_LIVE_USERDATA" >&2
else
	# Any other payload left from an earlier run is removed. Letting Obsidian keep
	# or fetch a different build would make the marker a lie: a probe answer
	# recorded against 1.13.7 would silently be a 1.14 answer.
	for stale in "$E2E_USERDATA"/obsidian-*.asar; do
		[ -f "$stale" ] || continue
		if [ "$(basename "$stale")" != "$E2E_APP_ASAR" ]; then
			rm -f "$stale"
			printf 'e2e: removed stale payload %s\n' "$(basename "$stale")"
		fi
	done
	cp -p "$E2E_LIVE_USERDATA/$E2E_APP_ASAR" "$E2E_USERDATA/" ||
		e2e_die "could not stage the Obsidian payload" 1
fi
[ -f "$E2E_LIVE_USERDATA/id" ] && cp -p "$E2E_LIVE_USERDATA/id" "$E2E_USERDATA/"

# `cli: true` is what the CLI checks before running a command. It lives in this
# instance's own obsidian.json, which is why enabling automation here never
# changes the setting in the user's Obsidian.
#
# `open: true` makes the vault open on launch instead of presenting the vault
# picker, so a headless run never blocks on a chooser.
# Flush-left body, plain `<<`: `<<-` strips leading tabs and would flatten the
# Python nesting along with this script's own indentation.
python3 -B - "$E2E_USERDATA/obsidian.json" "$E2E_VAULT" "$E2E_VAULT_KEY" <<'PY'
import json, sys, time
path, vault, key = sys.argv[1:4]
json.dump(
    {"cli": True, "vaults": {key: {"path": vault, "ts": int(time.time() * 1000), "open": True}}},
    open(path, "w"),
)
PY

rm -f "$E2E_SOCKET"

# Launched by path rather than through `open` or the obsidian:// scheme on
# purpose. Both of those hand the request to the already-running Obsidian, which
# would put the test vault in the user's session instead of a separate process.
#
# --use-mock-keychain redirects Electron's safeStorage away from the real login
# keychain. Without it macOS raises a modal "a keychain cannot be found" dialog at
# startup, which no automated run can dismiss. Nothing in this harness needs
# genuine secret storage, so the mock backend is strictly better here: it also
# guarantees the run can never touch the user's keychain.
env HOME="$E2E_USERDATA" "$E2E_OBSIDIAN_BIN" "--user-data-dir=$E2E_USERDATA" \
	--use-mock-keychain >"$E2E_ROOT/launch.log" 2>&1 &

# Poll rather than sleep a fixed interval: the socket appearing is the real
# readiness signal, and a fixed sleep is either flaky or needlessly slow.
ready=0
i=0
while [ "$i" -lt 60 ]; do
	if [ -S "$E2E_SOCKET" ] && pid=$(e2e_pid) && e2e_alive "$pid"; then
		ready=1
		break
	fi
	i=$((i + 1))
	sleep 1
done
[ "$ready" -eq 1 ] || e2e_die "isolated Obsidian did not become ready in 60s; see $E2E_ROOT/launch.log" 69


# The socket appears as soon as the main process starts, which is before the
# renderer has finished opening the vault. Wait for the CLI to actually answer, so
# readiness means "the vault is usable" rather than "a process exists".
e2e_wait_cli ||
	e2e_die "isolated Obsidian did not answer the CLI in 60s; see $E2E_ROOT/launch.log" 69

# Obsidian shows its "trust this author" modal only while the per-vault
# enable-plugin flag is absent, and that modal is a real dialog which blocks the
# run until a human clicks it. Turning restricted mode off explicitly is the same
# action as the modal's "Enable plugins" button and settles the flag, so the
# prompt appears on neither this launch nor any later one.
e2e_cli plugins:restrict off >/dev/null 2>&1 ||
	printf 'e2e: warning: could not disable restricted mode explicitly\n' >&2

# The plugin is listed in community-plugins.json before launch, but a vault seen
# for the first time still needs that flag settled before Obsidian will load it.
# Confirm it loaded rather than trusting the write above.
if e2e_wait_plugin_loaded; then
	printf 'e2e: up pid=%s socket=%s\n' "$(e2e_pid)" "$E2E_SOCKET"
	printf 'e2e: vault=%s\n' "$E2E_VAULT"
	printf 'e2e: plugin %s loaded\n' "$E2E_PLUGIN_ID"
	printf 'e2e: obsidian %s (installer %s), recorded in %s\n' \
		"$E2E_APP_VERSION" "$E2E_INSTALLER_VERSION" "${E2E_ENV_MARKER#"$E2E_VAULT"/}"
	printf 'e2e: drive it with scripts/e2e-cli.sh, reset the vault with task e2e:reset, stop it with scripts/e2e-down.sh\n'
else
	e2e_die "plugin $E2E_PLUGIN_ID did not load in 30s; inspect with scripts/e2e-cli.sh dev:errors" 69
fi
