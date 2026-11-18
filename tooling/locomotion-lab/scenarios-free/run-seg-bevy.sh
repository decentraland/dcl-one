#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# Bevy web: play the resync segments (segments/manifest.json, Kata qmt7) one segment and one repeat at a time; before
# each, teleport back to the track (parcel 24,44) so a run that left the scene does not shift the next spawn (the spawn
# is relative to the scene the player stands in). Same as run-bevy-safe.sh, per segment (each has its own spawn x,y,z,yaw).
#   LABEL=A bash run-seg-bevy.sh [id-regex]      env: LABEL (A|B: the engine build in pkg, names the output; required)
#                                                     REPEATS (2) OUT (traces/seg/bevy-$LABEL) DC_PORT (9333)
# Output: $OUT/rep<r>/<id>/<id>__fps60__r1.jsonl. Precondition as run-bevy.sh: vite :5173 with pkg-A or pkg-B,
# bevy-drive/serve-local-scene.sh start, session.mjs --headed on the track. Format 2 segments need nothing extra in Bevy.
set -u
L=$LAB
: "${LABEL:?LABEL=A or LABEL=B (the build loaded in pkg)}"
N=${REPEATS:-2}; OUT=${OUT:-$L/traces/seg/bevy-$LABEL}; pat=${1:-.}
mkdir -p "$OUT"
warm=true
node -e 'for (const s of require(process.argv[1])) if (new RegExp(process.argv[2]).test(s.id)) console.log([s.id, s.file, s.spawn, s.format].join("|"))' \
  "$L/scenarios-free/segments/manifest.json" "$pat" | while IFS='|' read -r id file spawn fmt; do
  for r in $(seq 1 "$N"); do
    bash "$L/bevy-drive/dc.sh" console '/teleport 24 44' > /dev/null; sleep 8
    echo "== $id rep$r format $fmt spawn $spawn $(date +%T)" | tee -a "$OUT/run.log"
    bash "$L/bevy-drive/dc.sh" run "suite.mjs {\"scenarios\":\"$file\",\"fps\":[60],\"repeats\":1,\"spawn\":\"$spawn\",\"base\":[20,40],\"warmup\":$warm,\"out\":\"$OUT/rep$r/$id\"}" \
      | tee -a "$OUT/run.log" || echo "FAILED $id rep$r" | tee -a "$OUT/run.log"
    warm=false
  done
done
