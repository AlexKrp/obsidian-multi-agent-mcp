#!/bin/sh
# Report whether the isolated instance is up, and prove which instance that is.
#
# The vault path is read back from the instance itself rather than echoed from our
# own configuration. If that ever disagrees with $E2E_VAULT, a command is aimed at
# the wrong Obsidian, and that is worth failing loudly over.
set -eu

. "$(dirname "$0")/e2e-env.sh"

printf 'plugin:   %s %s\n' "$E2E_PLUGIN_ID" "$E2E_PLUGIN_VERSION"
printf 'vault:    %s\n' "$E2E_VAULT"
printf 'userdata: %s\n' "$E2E_USERDATA"

# Report the build the vault was last probed against, which is not necessarily the
# build running now. A probe answer carries the marker from when it ran, so the two
# are only comparable when this matches.
if [ -f "$E2E_ENV_MARKER" ]; then
	printf 'recorded: %s\n' "$(tr -d ' \n' <"$E2E_ENV_MARKER")"
else
	printf 'recorded: <none> (run task e2e:reset)\n'
fi
printf 'current:  app %s, installer %s\n' "$E2E_APP_VERSION" "$E2E_INSTALLER_VERSION"

if ! pid=$(e2e_pid); then
	printf 'instance: not recorded (run scripts/e2e-up.sh)\n'
	exit 1
fi

if ! e2e_alive "$pid"; then
	printf 'instance: stale lock for pid %s (run scripts/e2e-down.sh)\n' "$pid"
	exit 1
fi

e2e_assert_our_pid "$pid"
printf 'instance: up (pid %s)\n' "$pid"

if [ ! -S "$E2E_SOCKET" ]; then
	printf 'socket:   missing\n'
	exit 1
fi
printf 'socket:   %s\n' "$E2E_SOCKET"

reported=$(e2e_cli vault info=path 2>/dev/null || true)

if [ "$reported" != "$E2E_VAULT" ]; then
	printf 'target:   MISMATCH: CLI reports %s\n' "${reported:-<unavailable>}" >&2
	exit 1
fi
printf 'target:   %s (confirmed)\n' "$reported"

# `plugin id=<id>` prints the manifest but does not echo the id back, so match on
# the manifest being present at all: asking about an unknown id is an error, and an
# error here means the plugin is not installed.
if e2e_cli plugin "id=$E2E_PLUGIN_ID" >/dev/null 2>&1; then
	printf 'plugin:   installed\n'
else
	printf 'plugin:   NOT installed\n' >&2
	exit 1
fi

# Loaded, not just installed: restricted mode or a stale enable-plugin flag can
# leave a correctly installed plugin sitting unloaded, which looks like success
# from the filesystem and is not.
if e2e_cli eval code="app.plugins.enabledPlugins.has('$E2E_PLUGIN_ID')" 2>/dev/null |
	grep -q true; then
	printf 'plugin:   loaded\n'
else
	printf 'plugin:   installed but NOT loaded\n' >&2
	exit 1
fi
