#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# bash ledge-wall/dbg.sh <only regex> [suite] [scene dir]: replay matching scenarios with the scene's DBG lines
cd $LAB
export NODE_OPTIONS="--import file:///$LAB/ledge-wall/quiet-loco.mjs"
LWDBG=1 harness/node_modules/.bin/tsx ledge-wall/sim.ts --scene ${3:-ledge-wall/scenes/dbg} --label dbg --suites ${2:-ledge} --only "$1" 2>&1
