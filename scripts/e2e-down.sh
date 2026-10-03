#!/bin/sh
# Stop the isolated Obsidian instance and nothing else.
#
# The instance is identified by the PID in its own SingletonLock, and that PID is
# verified against its command line before any signal is sent. Matching on a
# process name would also match the user's Obsidian, which is the one mistake this
# script exists to prevent.
set -eu

. "$(dirname "$0")/e2e-env.sh"

if ! pid=$(e2e_pid); then
	printf 'e2e: no isolated instance recorded; nothing to stop\n'
	exit 0
fi

if ! e2e_alive "$pid"; then
	printf 'e2e: instance already gone (pid %s)\n' "$pid"
	rm -f "$E2E_SOCKET"
	exit 0
fi

e2e_assert_our_pid "$pid"

kill -TERM "$pid" 2>/dev/null || true

# SIGTERM is the graceful path: Obsidian shuts down its vault and flushes state.
# Escalate only if it genuinely does not exit, so a wedged run cannot leave a
# stray process holding the socket.
i=0
while [ "$i" -lt 20 ]; do
	e2e_alive "$pid" || break
	i=$((i + 1))
	sleep 1
done

if e2e_alive "$pid"; then
	printf 'e2e: pid %s did not exit on SIGTERM; sending SIGKILL\n' "$pid" >&2
	kill -KILL "$pid" 2>/dev/null || true
	sleep 1
fi

e2e_alive "$pid" && e2e_die "could not stop pid $pid" 69

rm -f "$E2E_SOCKET"
printf 'e2e: down (pid %s)\n' "$pid"
