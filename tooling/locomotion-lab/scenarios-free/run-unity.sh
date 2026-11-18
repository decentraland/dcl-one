#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# Unity: run every free-run scenario (Kata qmt7; one sub-suite per spawn) in order, one run_locomotion_suite each, waiting for each.
#   bash tooling/locomotion-lab/scenarios-free/run-unity.sh [sub-regex]
#   env: PORT (8123) REPEATS (2) OUT (traces/geo-unity)
# Precondition: Unity standalone already running with --debug --mcp --dclenv zone --realm sdk7testscenes.dcl.eth
# --position 20,40, the player standing in scene 20,40 (move with MCP move_to, world = scene + 320,640, or /goto-local
# via send_chat; never the MCP teleport tool). Stops at the first sub-suite that does not start or is cancelled.
set -u
LOCO=$LAB
M="$LOCO/mcp.sh"; PORT=${PORT:-8123}; REPEATS=${REPEATS:-2}; OUT=${OUT:-$LOCO/traces/free-unity}
pat=${1:-.}
grep -v '^#' "$LOCO/scenarios-free/spawns.tsv" | grep -E -- "^($pat)" | while IFS=$'\t' read -r sub spawn start; do
  echo "== $sub spawn $spawn $(date +%T)"
  r=$(bash "$M" "$PORT" tools/call "{\"name\":\"run_locomotion_suite\",\"arguments\":{\"suite\":\"$LOCO/scenarios-free/$sub\",\"repeats\":$REPEATS,\"spawn\":\"$spawn\",\"input\":\"component\",\"dt\":\"real\",\"animations\":false,\"out\":\"$OUT/$sub\"}}")
  echo "$r" | grep -Eq 'state[^a-z]+running' || { echo "did not start: $r"; exit 1; }
  while :; do
    s=$(bash "$M" "$PORT" tools/call '{"name":"get_locomotion_status","arguments":{"waitSec":25}}')
    echo "$s" | grep -Eq 'state[^a-z]+completed' && break
    echo "$s" | grep -Eq 'state[^a-z]+(cancelled|idle)' && { echo "stopped: $s"; exit 1; }
  done
  echo "$s" | grep -Eo 'runsDone[^,]*,[^,]*runsTotal[^,]*|errors[^]]*]'
done
