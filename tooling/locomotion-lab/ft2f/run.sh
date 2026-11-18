#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# bash ft2f/run.sh <label> <scene dir> [sim.ts options: --sched ... --engine ...]
# Geometry replay of every set (stairs/slopes on traces/geo-bevy-986cc9e77, ledge/wall/hard-landing on
# traces/geo-bevy-b5d912a12) into ft2f/sim/<label>, then the stairs-slopes, ledge-wall and hard-landing scores
# (tag ft2f-<label>). Prints one summary block.
set -e
cd $LAB
export NODE_OPTIONS="--import=file:///$LAB/ledge-wall/quiet-loco.mjs"
label=$1; src=$2; shift 2
T=harness/node_modules/.bin/tsx
rm -rf ft2f/sim/$label
$T ft2f/sim.ts --scene $src --label $label --bevy traces/geo-bevy-986cc9e77 --suites stairs,slopes "$@" > /dev/null &
$T ft2f/sim.ts --scene $src --label $label --bevy traces/geo-bevy-b5d912a12 --suites ledge,wall,hard-landing "$@" > /dev/null &
wait
node stairs-slopes/score.mjs ft2f/sim/$label ft2f-$label > /dev/null
node ledge-wall/score.mjs ft2f/sim/$label ft2f-$label > /dev/null
node ft2f/hardland.mjs ft2f/sim/$label ft2f-$label > /dev/null
echo "== $label ($*)"

grep -E "^slopes" stairs-slopes/out/score-ft2f-$label.txt | awk '{split($NF,a,"/"); m+=a[1]; t+=a[2]} END {print "slopes " m "/" t}'
grep -E "^stairs (up|down)" stairs-slopes/out/score-ft2f-$label.txt | awk '{split($NF,a,"/"); m+=a[1]; t+=a[2]} END {print "stairs " m "/" t}'
sed -n '/== counts/,/^wall/p' ledge-wall/out/score-ft2f-$label.txt | tail -n +2 | tr -s ' ' | paste -sd' ' -
grep "^match" ft2f/out/hardland-ft2f-$label.txt | sed 's/^/stun /'
