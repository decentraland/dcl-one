#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# Unity: re-record the flat reference suites (horizontal h, jump, double jump dj) on the open track of scene 20,40.
# One run_locomotion_suite per suite line of spawns.tsv whose name matches the regex, waiting for each.
#   bash tooling/locomotion-lab/flat-2040/run-unity.sh core     # h-core, jump-core, dj-core: 42 runs, ~4 min
#   bash tooling/locomotion-lab/flat-2040/run-unity.sh rest     # the other 210 runs, ~20 min
#   bash tooling/locomotion-lab/flat-2040/run-unity.sh '^h-'    # any regex on the suite name
#   env: PORT (8123) REPEATS (2) OUT (traces/unity-2040) ANIM (false; true only keeps the Animator on, it records no
#        animator state in build bb3d9496b8)
# Traces go to $OUT/<group>/unity/<id>__fps<fps>__r<n>.jsonl, group = h | jump | dj (core and rest share a folder).
# Precondition: Unity standalone running with --debug --mcp --dclenv zone --realm sdk7testscenes.dcl.eth --position 20,40,
# the player standing in scene 20,40 (spawn is scene-relative to the scene the player stands in). Never the MCP teleport
# tool. Stops at the first suite that does not start, is cancelled, or whose trace header is not scene base 20,40.
set -u
LOCO=$LAB
F="$LOCO/flat-2040"; M="$LOCO/mcp.sh"
PORT=${PORT:-8123}; REPEATS=${REPEATS:-2}; OUT=${OUT:-$LOCO/traces/unity-2040}; ANIM=${ANIM:-false}
pat=${1:?usage: run-unity.sh <suite-regex: core | rest | all | h-core ...>}; [ "$pat" = all ] && pat=.
[ -d "$F/suites/h-core" ] || bash "$F/make-suites.sh" >/dev/null
grep -v '^#' "$F/spawns.tsv" | awk -F'\t' -v p="$pat" '$1 ~ p' | while IFS=$'\t' read -r suite group spawn; do
  n=$(ls "$F/suites/$suite"/*.json 2>/dev/null | wc -l)
  [ "$n" -gt 0 ] || { echo "no scenarios in suites/$suite"; exit 1; }
  echo "== $suite: $n scenarios x $REPEATS, spawn $spawn, out $OUT/$group, animations $ANIM, $(date +%T)"
  mkdir -p "$OUT/$group/unity"; mark="$OUT/$group/.started-$suite"; touch "$mark"
  r=$(bash "$M" "$PORT" tools/call "{\"name\":\"run_locomotion_suite\",\"arguments\":{\"suite\":\"$F/suites/$suite\",\"repeats\":$REPEATS,\"spawn\":\"$spawn\",\"input\":\"component\",\"dt\":\"real\",\"animations\":$ANIM,\"out\":\"$OUT/$group\"}}")
  echo "$r" | grep -Eq 'state[^a-z]+running' || { echo "did not start: $r"; exit 1; }
  checked=0
  while :; do
    s=$(bash "$M" "$PORT" tools/call '{"name":"get_locomotion_status","arguments":{"waitSec":25}}')
    if [ $checked = 0 ]; then
      first=$(find "$OUT/$group/unity" -name '*.jsonl' -newer "$mark" 2>/dev/null | head -1)
      if [ -n "$first" ]; then
        checked=1
        head -1 "$first" | grep -q 'base 20,40' || {
          echo "WRONG PLACE, cancelling: $(head -1 "$first" | grep -o '"position":"[^"]*"')"
          bash "$M" "$PORT" tools/call '{"name":"cancel_locomotion_suite","arguments":{}}' >/dev/null; exit 1; }
        echo "   place ok: $(head -1 "$first" | grep -o '"position":"[^"]*"')"
      fi
    fi
    echo "$s" | grep -Eq 'state[^a-z]+completed' && break
    echo "$s" | grep -Eq 'state[^a-z]+(cancelled|idle)' && { echo "stopped: $s"; exit 1; }
    [ -n "$s" ] || { echo "MCP not answering on :$PORT"; exit 1; }
  done
  echo "$s" | grep -Eo 'runsDone[^,]*,[^,]*runsTotal[^,]*|errors[^]]*]'
done
