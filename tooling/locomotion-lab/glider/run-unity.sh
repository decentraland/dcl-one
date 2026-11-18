#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# Unity: record the glider suites (Kata qnvx) on the open track of scene 20,40, as flat-2040/run-unity.sh does.
#   bash tooling/locomotion-lab/glider/run-unity.sh glide    # double jump ON (the usual session): 12 runs x 2
#   bash tooling/locomotion-lab/glider/run-unity.sh dj-off   # Unity relaunched with --double-jump false: 12 x 2
#   env: PORT (8123) REPEATS (2) OUT (traces/unity-glide) ANIM (false)
# Traces go to $OUT/<glide|dj-off>/unity/<id>__fps60__r<n>.jsonl.
# Precondition: Unity standalone running with --debug --mcp --dclenv zone --realm sdk7testscenes.dcl.eth --position 20,40
# (dj-off: the same with --double-jump false appended), the player standing in scene 20,40 (the spawn is relative to the
# scene the player stands in). Never the MCP teleport tool: move only with move_to or /goto-local.
# Stops at once (cancelling the suite) if the first trace's header is not scene base 20,40 or its double_jump flag is not
# the one the suite needs.
set -u
LOCO=$LAB
M="$LOCO/mcp.sh"
PORT=${PORT:-8123}; REPEATS=${REPEATS:-2}; OUT=${OUT:-$LOCO/traces/unity-glide}; ANIM=${ANIM:-false}
case "${1:-}" in
  glide) suite="$LOCO/glider/scenarios-glide"; group=glide; dj=true ;;
  dj-off) suite="$LOCO/glider/scenarios-dj-off"; group=dj-off; dj=false ;;
  *) echo "usage: run-unity.sh glide | dj-off"; exit 1 ;;
esac
spawn=64,0,52
n=$(ls "$suite"/*.json | wc -l)
echo "== $group: $n scenarios x $REPEATS, spawn $spawn, double_jump must be $dj, out $OUT/$group, $(date +%T)"
mkdir -p "$OUT/$group/unity"; mark="$OUT/$group/.started"; touch "$mark"
r=$(bash "$M" "$PORT" tools/call "{\"name\":\"run_locomotion_suite\",\"arguments\":{\"suite\":\"$suite\",\"repeats\":$REPEATS,\"spawn\":\"$spawn\",\"input\":\"component\",\"dt\":\"real\",\"animations\":$ANIM,\"out\":\"$OUT/$group\"}}")
echo "$r" | grep -Eq 'state[^a-z]+running' || { echo "did not start: $r"; exit 1; }
checked=0
while :; do
  s=$(bash "$M" "$PORT" tools/call '{"name":"get_locomotion_status","arguments":{"waitSec":25}}')
  if [ $checked = 0 ]; then
    first=$(find "$OUT/$group/unity" -name '*.jsonl' -newer "$mark" 2>/dev/null | head -1)
    if [ -n "$first" ]; then
      checked=1
      h=$(head -1 "$first")
      if ! echo "$h" | grep -q 'base 20,40' || ! echo "$h" | grep -q "\"double_jump\":$dj"; then
        echo "WRONG PLACE OR FLAG, cancelling: $(echo "$h" | grep -o '"position":"[^"]*"') $(echo "$h" | grep -o '"double_jump":[a-z]*')"
        bash "$M" "$PORT" tools/call '{"name":"cancel_locomotion_suite","arguments":{}}' >/dev/null; exit 1
      fi
      echo "   place and flag ok: $(echo "$h" | grep -o '"position":"[^"]*"') $(echo "$h" | grep -o '"double_jump":[a-z]*')"
    fi
  fi
  echo "$s" | grep -Eq 'state[^a-z]+completed' && break
  echo "$s" | grep -Eq 'state[^a-z]+(cancelled|idle)' && { echo "stopped: $s"; exit 1; }
  [ -n "$s" ] || { echo "MCP not answering on :$PORT"; exit 1; }
done
echo "$s" | grep -Eo 'runsDone[^,]*,[^,]*runsTotal[^,]*|errors[^]]*]'
echo "done $(date +%T): $(ls "$OUT/$group/unity"/*.jsonl | wc -l) traces in $OUT/$group/unity"
