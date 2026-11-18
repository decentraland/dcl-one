#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# bash ledge-wall/build.sh [src]: sdk-commands build (bundle + type check) of a copy of the movement scene (default the
# tree's src). Prints the bundle size and the type errors outside node_modules (the SDK's own d.ts errors are listed
# as a count: they come from the pinned runtime package and are the same for every src).
B=$LAB/ledge-wall/build-check
rm -rf $B/src $B/bin; mkdir -p $B/src; cp ${1:-$REPO/rendering/bevy-explorer/source/movement-scene/src}/* $B/src/
cd $B
out=$(node_modules/.bin/sdk-commands build --skip-install 2>&1 | sed 's/\x1b\[[0-9;]*m//g')
echo "bundle: $(wc -c < bin/game.js 2>/dev/null || echo missing) bytes"
echo "type errors in src: $(echo "$out" | grep -c '^src/.*error TS')"; echo "$out" | grep '^src/.*error TS'
echo "type errors in node_modules d.ts: $(echo "$out" | grep -c '^node_modules/.*error TS')"
