#!/bin/sh
# Runs a command on a private session bus with a Secret Service of its own:
# the Linux key store's CI step (freedom-core design 0013, PRF-7j; as
# freedom-core's scripts/keystore-secret-service.sh, PRF-7c).
#
#   dbus-run-session -- scripts/ci/keystore-secret-service.sh <command> [<arg> ...]
#
# dbus-run-session makes the bus. This script starts gnome-keyring on it,
# with its secrets component only, in a home and runtime directory of its
# own, its login keyring made and unlocked with a random password, and the
# keyring's default collection on it. The command gets
# FREEDOM_TEST_SECRET_SERVICE, the address of that bus: the tests check it
# is their session bus before any key-store call
# (test/helpers/secret-service-bus.js), and everywhere it isn't, Jest points
# the helper at no bus at all (test/helpers/jest-no-user-bus.js). So no
# user's own bus or keyring is ever used.
set -eu

bus="${DBUS_SESSION_BUS_ADDRESS:-}"
case "$bus" in
"")
	echo "no session bus: run this under dbus-run-session" >&2
	exit 2
	;;
*/run/user/*)
	echo "refusing a user's own session bus: $bus" >&2
	exit 2
	;;
esac

home="$(mktemp -d)"
trap 'rm -rf "$home"' EXIT
mkdir -m 0700 "$home/run"
password="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
# A daemon of this bus's own: a fresh runtime directory, so it doesn't hand
# over to another gnome-keyring's control socket.
printf '%s' "$password" |
	HOME="$home" XDG_DATA_HOME="$home/data" XDG_RUNTIME_DIR="$home/run" \
		gnome-keyring-daemon --unlock --components=secrets >/dev/null

# It owns the Secret Service's name on this bus once it has started (the
# command above returns as it forks), with a default collection.
tries=0
until dbus-send --session --print-reply --dest=org.freedesktop.DBus \
	/org/freedesktop/DBus org.freedesktop.DBus.GetNameOwner \
	string:org.freedesktop.secrets >/dev/null 2>&1; do
	tries=$((tries + 1))
	if [ "$tries" -ge 100 ]; then
		echo "gnome-keyring didn't take the Secret Service's name" >&2
		exit 1
	fi
	sleep 0.1
done
dbus-send --session --print-reply --dest=org.freedesktop.secrets \
	/org/freedesktop/secrets org.freedesktop.Secret.Service.ReadAlias \
	string:default | grep -q "/org/freedesktop/secrets/collection/"

export FREEDOM_TEST_SECRET_SERVICE="$bus"
"$@"
