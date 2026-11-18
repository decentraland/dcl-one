#!/bin/sh
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# usage: sweep.sh <scene> [params-json-file...]; prints bevy score + families
cd $LAB
scene=$1; shift
if [ $# -eq 0 ]; then
  pnpm dlx tsx harness/run.ts --scene $scene --modes bevy --no-validate 2>&1 | grep -E "SCORE mode|per family"
else
  for p in "$@"; do echo "== $p"; pnpm dlx tsx harness/run.ts --scene $scene --params harness/candidates/scratch-tools/$p --modes bevy --no-validate 2>&1 | grep -E "SCORE mode|per family"; done
fi
