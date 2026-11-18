#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# bash ft2f/coyote.sh <label> <scene dir> [sim.ts options]: the ledge press scenarios with the first press moved -6..+6
# frames (b5d912a12 live input), then ft2f/coyote-window.mjs <label> -> ft2f/out/coyote-window-<label>.txt
cd $LAB
export NODE_OPTIONS="--import=file:///$LAB/ledge-wall/quiet-loco.mjs"
label=$1; src=$2; shift 2
rm -rf ft2f/sim/cw-$label
for n in -6 -5 -4 -3 -2 -1 0 1 2 3 4 5 6; do
  harness/node_modules/.bin/tsx ft2f/sim.ts --scene $src --label cw-$label/s$n --bevy traces/geo-bevy-b5d912a12 --suites ledge --only 'coyote-p|dj-ledge-press0\.(35|45|55)' --press-shift $n "$@" > /dev/null &
done
wait
node ft2f/coyote-window.mjs $label | grep -E "latest|Unity|harness"
