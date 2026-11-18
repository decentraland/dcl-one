#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# bash ledge-wall/coyote-sweep.sh <label> <scene dir>: replay the ledge press scenarios with the first press moved
# -6..+6 frames (live input and reply schedules), then node ledge-wall/coyote-window.mjs <label>.
cd $LAB
export NODE_OPTIONS="--import file:///$LAB/ledge-wall/quiet-loco.mjs"
label=$1; src=$2
for n in -6 -5 -4 -3 -2 -1 0 1 2 3 4 5 6; do
  harness/node_modules/.bin/tsx ledge-wall/sim.ts --scene $src --label cw-$label/s$n --suites ledge --only 'coyote-p|dj-ledge-press0\.(35|45|55)' --press-shift $n > /dev/null &
done
wait
node ledge-wall/coyote-window.mjs $label
