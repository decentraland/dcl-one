#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# Flat-world regressions of a scene source: double jump vs Unity (suite A), hard-landing stun, single jump, horizontal,
# S3/S3-dj stage predictions. (from tooling/locomotion-lab) bash ledge-wall/reg.sh <tag> <scene src dir>
set -u
cd $LAB
export NODE_OPTIONS="--import file:///$LAB/ledge-wall/quiet-loco.mjs"
T=harness/node_modules/.bin/tsx
tag=$1; src=$2; out=anim-t7-t8/reg/$tag; mkdir -p $out
$T harness/dj.ts --scene $src --unity traces/unity-dj/unity --unity-spread double-jump/real/phase-sweep.json --quantize ceil --json $out/dj.json > $out/dj.txt 2>&1 &
$T stun-coyote/stun.ts --scene $src --json $out/stun.json > $out/stun.txt 2>&1 &
$T harness/jump.ts --scenes $src --rows --json $out/jump.json > $out/jump.txt 2>&1 &
$T harness/run.ts --scene $src --modes bevy,ideal --no-validate --json $out/run.json > $out/run.txt 2>&1 &
$T harness/candidates/scratch-tools/jump-sweep.ts --scenes $src --traces traces/stages/S3-jumps-60-2026-11-16T18-36-59 --with-profiles --json $out/jump-sweep.json > $out/jump-sweep.txt 2>&1 &
$T harness/candidates/scratch-tools/dj-stage.ts sweep --scene $src --scenarios double-jump/scenarios-dj --ids $(node stages/gen-expect.mjs --dj-ids) --traces traces/stages/S3-jumps-60-2026-11-16T20-15-25 --unity traces/unity-dj/unity --unity-spread double-jump/real/phase-sweep.json --quantize ceil --json $out/dj-sweep.json > $out/dj-sweep.txt 2>&1 &
wait
grep -h "opening class" $out/dj.txt
echo "stun lines: $(grep -c harness $out/stun.txt)"
tail -3 $out/run.txt; grep -A3 "^SUMMARY" $out/jump.txt
