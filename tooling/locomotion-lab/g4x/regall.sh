#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# bash g4x/regall.sh <tag> <scene dir>: copy of 01d4/regall.sh; top-level outputs in g4x/out/<tag>, sub-tool outputs under tag g4x-<tag>.
# reg.sh (dj, stun, jump, run, S3 jump-sweep, S3-dj sweep) -> ledge-wall/reg/01d4-<tag>; geometry sets (ft2f/run.sh,
# assist slopeLimit,snap,step: replay and redispatch 0 %) -> ft2f/sim/01d4-<tag>-*; glide and dj-off suites (dj.ts).
set -u
cd $LAB
export NODE_OPTIONS="--import=file:///$LAB/ledge-wall/quiet-loco.mjs"
T=harness/node_modules/.bin/tsx
tag=g4x-$1; src=$2; out=g4x/out/$1; mkdir -p $out
bash ledge-wall/reg.sh $tag $src > $out/reg.txt 2>&1 &
bash ft2f/run.sh $tag-replay $src --sched replay --assist slopeLimit,snap,step > $out/geo-replay.txt 2>&1 &
bash ft2f/run.sh $tag-re0 $src --sched redispatch --re-late 0 --assist slopeLimit,snap,step > $out/geo-re0.txt 2>&1 &
$T harness/dj.ts --scene $src --suite glider/scenarios-glide --unity traces/unity-glide/glide/unity --quantize ceil --modes ideal,udt --rows > $out/glide.txt 2>&1 &
$T harness/dj.ts --scene $src --suite glider/scenarios-dj-off --unity traces/unity-glide/dj-off/unity --const AIR_JUMP_COUNT=0 --quantize ceil --modes ideal,udt --rows > $out/djoff.txt 2>&1 &
wait
echo done
