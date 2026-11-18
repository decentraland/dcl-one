#!/bin/bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# Prediction step (stages/README.txt section 3) into stages/_pred, then copy to $1 (snapshot dir).
# DJ_UNITY overrides the dj-stage --unity value (default from README).
set -e
cd $LAB
export NODE_OPTIONS=--import=file:///$LAB/ledge-wall/quiet-loco.mjs
T=harness/node_modules/.bin/tsx
SRC=../../rendering/bevy-explorer/source/movement-scene/src
DJ_UNITY=${DJ_UNITY:-traces/unity-dj/unity}
$T harness/run.ts --modes bevy,ideal --no-validate --json stages/_pred/horizontal.json > stages/_pred/horizontal.txt
$T harness/candidates/scratch-tools/phase-sweep.ts --with-profiles --trace traces/stages/S0-smoke-2026-11-16T15-19-32/jog-W-hold2.0-release__fps60__r1.jsonl --json stages/_pred/horizontal-sweep.json > stages/_pred/horizontal-sweep.txt
$T harness/jump.ts --scenes $SRC --rows --json stages/_pred/jump.json > stages/_pred/jump.txt
$T harness/candidates/scratch-tools/buffer-pred.ts $SRC stages/_pred/jump-stand-buffer.json > stages/_pred/buffer.json
$T harness/candidates/scratch-tools/jump-sweep.ts --scenes $SRC --traces traces/stages/S3-jumps-60-2026-11-16T18-36-59 --with-profiles --json stages/_pred/jump-sweep.json > stages/_pred/jump-sweep.txt
$T harness/candidates/scratch-tools/dj-stage.ts sweep --scene $SRC --scenarios double-jump/scenarios-dj --ids $(node stages/gen-expect.mjs --dj-ids) --traces traces/stages/S3-jumps-60-2026-11-16T20-15-25 --unity $DJ_UNITY --unity-spread double-jump/real/phase-sweep.json --quantize ceil --json stages/_pred/dj-sweep.json > stages/_pred/dj-sweep.txt
if [ -z "$SKIP_CPU" ]; then $T harness/candidates/scratch-tools/cpu-bench.ts --baseline stages/_pred/cpu-baseline.json --json stages/_pred/cpu.json > stages/_pred/cpu.txt || echo "cpu-bench exit $?"; fi
mkdir -p "$1"; cp stages/_pred/*.json stages/_pred/*.txt "$1"/
set +e
node stages/gen-expect.mjs --diff > "$1/gen-expect-diff.txt" 2>&1; echo "gen-expect --diff exit $?" | tee -a "$1/gen-expect-diff.txt"
