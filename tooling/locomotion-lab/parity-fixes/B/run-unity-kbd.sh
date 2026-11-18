#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# Re-record the diagonal parity scenarios in the Unity standalone through the KEYBOARD seam (the component seam
# normalizes the axes, so its traces show the old diagonal law). Live run: the orchestrator's job.
#   bash tooling/locomotion-lab/parity-fixes/B/run-unity-kbd.sh [flat|free|all]
#   env: PORT (8123) REPEATS (2) OUT (traces/unity-kbd-diag)
# Precondition (unity-recorder.md): Unity standalone running with --debug --mcp --dclenv zone --realm sdk7testscenes.dcl.eth
# --position 20,40, the player standing in scene 20,40 (move with /goto-local via send_chat or MCP move_to, never
# the MCP teleport tool). Standalone needs no Game-view focus for the keyboard seam.
# flat: 5 flat-ground scenarios (parity-fixes/B/unity-kbd/flat: jump-jog-W-to-WD-atpress, jump-jog-WD-tap0.1,
#   jump-jog-SA-tap0.1, jump-run-WD-tap0.1, dj-jog-W-to-WD-at-2nd), spawn on the flat centre of the track (64,0,40,0);
#   the old component traces were recorded on flat ground at 87,-1, so compare positions relative to the spawn.
# free: the scenarios-free sub-suites that hold a diagonal (all but slope80-block-B), spawns from spawns.tsv.
set -u
LOCO=$LAB
M="$LOCO/mcp.sh"; PORT=${PORT:-8123}; REPEATS=${REPEATS:-2}; OUT=${OUT:-$LOCO/traces/unity-kbd-diag}
what=${1:-all}
run() { # suite spawn out
  echo "== $1 spawn $2 $(date +%T)"
  r=$(bash "$M" "$PORT" tools/call "{\"name\":\"run_locomotion_suite\",\"arguments\":{\"suite\":\"$1\",\"repeats\":$REPEATS,\"spawn\":\"$2\",\"input\":\"keyboard\",\"dt\":\"real\",\"animations\":false,\"out\":\"$3\"}}")
  echo "$r" | grep -Eq 'state[^a-z]+running' || { echo "did not start: $r"; exit 1; }
  while :; do
    s=$(bash "$M" "$PORT" tools/call '{"name":"get_locomotion_status","arguments":{"waitSec":25}}')
    echo "$s" | grep -Eq 'state[^a-z]+completed' && break
    echo "$s" | grep -Eq 'state[^a-z]+(cancelled|idle)' && { echo "stopped: $s"; exit 1; }
  done
  echo "$s" | grep -Eo 'runsDone[^,]*,[^,]*runsTotal[^,]*|inputMismatchFrames[^,]*|errors[^]]*]' | sort | uniq -c
}
if [ "$what" = flat ] || [ "$what" = all ]; then
  run "$LOCO/parity-fixes/B/unity-kbd/flat" "64,0,40,0" "$OUT/flat"
fi
if [ "$what" = free ] || [ "$what" = all ]; then
  grep -v '^#' "$LOCO/scenarios-free/spawns.tsv" | grep -v '^slope80-block-B' | while IFS=$'\t' read -r sub spawn start; do
    run "$LOCO/scenarios-free/$sub" "$spawn" "$OUT/free/$sub"
  done
fi
# Offline comparison afterwards (from tooling/locomotion-lab), B against the keyboard traces vs A:
#   POSERR=1 harness/node_modules/.bin/tsx parity-fixes/tools/yaw.ts --var A=parity-fixes/scenes/pfA \
#     --var B=parity-fixes/scenes/pfB --unity $OUT/flat --sched lag1 | sed -n '/position vs trace/,$p'
#   harness/node_modules/.bin/tsx harness/jump.ts --scenes parity-fixes/scenes/pfA,parity-fixes/scenes/pfB --rows   (after
#     pointing harness/extract.ts SOURCES at $OUT/flat for the unity-jump profiles)
