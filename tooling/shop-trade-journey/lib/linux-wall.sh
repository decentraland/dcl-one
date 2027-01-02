#!/bin/sh
# Runs a program on Linux with no route outside: linux-wall.sh <empty run folder> <program> [argument]...
# Needs no root. Inside there is only loopback, sudo can't work, the machine's /run is hidden, with the
# sockets of Docker and the name service, and only /tmp, the run folder, can be written.
# When the program, bwrap or whoever started it ends, the kernel ends everything inside.
# The user keeps its groups, such as docker: with /run hidden, the disk read-only and bwrap's own /dev, they open nothing.
# checkWall() reads the machine's list of sockets, opened here, and fails if one is visible inside.
set -eu
run=$(realpath "$1")
shift
exec /usr/bin/bwrap --unshare-user --unshare-net --unshare-pid --unshare-ipc --cap-drop ALL --die-with-parent \
  --ro-bind / / --dev /dev --proc /proc --tmpfs /run --ro-bind-data 3 /run/outside-sockets --bind "$run" /tmp --setenv TMPDIR /tmp --chdir / -- "$@" 3</proc/net/unix
