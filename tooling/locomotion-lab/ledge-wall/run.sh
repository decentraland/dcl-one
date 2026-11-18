#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# bash ledge-wall/run.sh <label> [scene dir, default the tree]: snapshot the scene, replay ledge/wall/hard-landing on it and score.
set -e
cd $LAB
export NODE_OPTIONS="--import file:///$LAB/ledge-wall/quiet-loco.mjs"
label=$1; src=${2:-$REPO/rendering/bevy-explorer/source/movement-scene/src}
mkdir -p ledge-wall/scenes/$label; cp $src/*.ts* ledge-wall/scenes/$label/
rm -rf ledge-wall/sim/$label
harness/node_modules/.bin/tsx ledge-wall/sim.ts --scene ledge-wall/scenes/$label --label $label > /dev/null
node ledge-wall/score.mjs ledge-wall/sim/$label $label
