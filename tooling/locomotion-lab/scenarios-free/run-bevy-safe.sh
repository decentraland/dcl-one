#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# run-bevy.sh one sub-suite and one repeat at a time; before each, teleport back to the track (parcel 24,44) so a run that
# left the scene does not shift the next spawn (the spawn is relative to the scene the player stands in).
#   bash run-bevy-safe.sh <sub> [<sub>...]   env: REPEATS (2) OUT (traces/free-bevy)
L=$LAB; OUT=${OUT:-$L/traces/free-bevy}; N=${REPEATS:-2}
for sub in "$@"; do for r in $(seq 1 $N); do
  bash $L/bevy-drive/dc.sh console '/teleport 24 44' > /dev/null; sleep 8
  REPEATS=1 WARMUP=false OUT=$OUT/rep$r bash $L/scenarios-free/run-bevy.sh "$sub" || echo "FAILED $sub r$r"
done; done
