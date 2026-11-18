#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# Bevy web: run every sub-suite of one geo suite in order through a live session.mjs (no browser reboot per spawn).
#   bash tooling/locomotion-lab/scenarios-geo/run-bevy.sh <ledge|slopes|stairs|wall|hard-landing> [sub-regex]
#   env: DC_PORT (9333) REPEATS (2) OUT (traces/geo-bevy) WARMUP (true for the first sub-suite only)
#        START (still|placed): /movement_trace --start for every sub-suite, over spawns.tsv column 3
# Start: spawns.tsv column 3 "placed" (edge-* and slope a*-mid spawns) runs /movement_trace play --start placed: one
# placement, t = 0 on the first grounded frame `settle` s after it, wherever the player is (sliding or not), as the
# Unity recorder starts. Empty = the recorder's default (still, grounded and within 0.02 m of the spawn).
# Precondition (stages/README.txt §1): vite on :5173 with the current engine build (one that has --start placed for
# those rows), bevy-drive/serve-local-scene.sh start (current tree's movement scene; never the old or the empty one), then
#   node tooling/locomotion-lab/bevy-drive/session.mjs --headed --guest-first --url 'http://localhost:5173/?baseDomain=decentraland.zone&realm=sdk7testscenes.dcl.eth&position=20,40&portables=http%3A%2F%2Flocalhost%3A8010'
# A failing sub-suite is logged and skipped.
set -u
LOCO=$LAB
REPEATS=${REPEATS:-2}; OUT=${OUT:-$LOCO/traces/geo-bevy}; warm=${WARMUP:-true}
suite=${1:?suite}; pat=${2:-.}
mkdir -p "$OUT/$suite"
grep -v '^#' "$LOCO/scenarios-geo/$suite/spawns.tsv" | grep -E -- "^($pat)" | while IFS=$'\t' read -r sub spawn start; do
  start=${START:-${start:-}}; start=${start//$'\r'/}
  case "$start" in ''|still|placed) ;; *) echo "== $suite/$sub: bad start '$start' (still|placed)" | tee -a "$OUT/$suite/run.log"; continue ;; esac
  echo "== $suite/$sub spawn $spawn start ${start:-still} $(date +%T)" | tee -a "$OUT/$suite/run.log"
  bash "$LOCO/bevy-drive/dc.sh" run "suite.mjs {\"scenarios\":\"$LOCO/scenarios-geo/$suite/$sub\",\"fps\":[60],\"repeats\":$REPEATS,\"spawn\":\"$spawn\",${start:+\"start\":\"$start\",}\"base\":[20,40],\"warmup\":$warm,\"out\":\"$OUT/$suite/$sub\"}" | tee -a "$OUT/$suite/run.log"
  warm=false
done
