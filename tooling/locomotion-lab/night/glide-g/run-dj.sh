#!/bin/sh
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# dj.ts regressions, HEAD copy vs fix copy (from tooling/locomotion-lab)
export NODE_OPTIONS=--import=file:///$LAB/ledge-wall/quiet-loco.mjs
T=harness/node_modules/.bin/tsx
O=night/glide-g/results
mkdir -p $O
for s in head fix; do
  nice $T harness/dj.ts --scene night/glide-g/$s --unity traces/unity-dj/unity,traces/unity-2040/dj/unity --quantize ceil --unity-spread double-jump/real/phase-sweep.json --json $O/dj-$s.json > $O/dj-$s.txt 2>&1
  nice $T harness/dj.ts --scene night/glide-g/$s --suite glider/scenarios-glide --unity traces/unity-glide/glide/unity --quantize ceil --modes ideal,udt --json $O/glide-$s.json > $O/glide-$s.txt 2>&1
  nice $T harness/dj.ts --scene night/glide-g/$s --suite glider/scenarios-dj-off --unity traces/unity-glide/dj-off/unity --const AIR_JUMP_COUNT=0 --quantize ceil --modes ideal,udt --json $O/djoff-$s.json > $O/djoff-$s.txt 2>&1
done
echo done
