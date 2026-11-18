#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# Unity: play the resync segments (segments/manifest.json, Kata qmt7) one segment and one repeat at a time through MCP;
# before each, put the player back at the track centre (scene 64,64 = world 384,704) and wait until it stands in the scene,
# as run-unity-safe.sh, so a run that left the scene does not shift the next spawn.
#   bash run-seg-unity.sh [id-regex]    env: PORT (8123) REPEATS (2) OUT (traces/seg/unity)
#                                            FORMATS ("1 2"; "1" for a recorder build without the camera track)
# Output: $OUT/rep<r>/<id>/unity/<id>__fps60__r1.jsonl. Format 2 segments need the recorder of PR #10652 with the camera
# track (commit 557555b97b "feat: camera track in locomotion scenarios"); an older build refuses format 2.
# Precondition: standalone with --debug --mcp --dclenv zone --realm sdk7testscenes.dcl.eth --position 20,40.
set -u
L=$LAB; M=$L/mcp.sh; PORT=${PORT:-8123}
N=${REPEATS:-2}; OUT=${OUT:-$L/traces/seg/unity}; FORMATS=${FORMATS:-1 2}; pat=${1:-.}
mkdir -p "$OUT"
node -e 'for (const s of require(process.argv[1])) if (new RegExp(process.argv[2]).test(s.id)) console.log([s.id, s.file, s.spawn, s.format].join("|"))' \
  "$L/scenarios-free/segments/manifest.json" "$pat" | while IFS='|' read -r id file spawn fmt; do
  case " $FORMATS " in *" $fmt "*) ;; *) echo "== $id format $fmt: skipped (FORMATS=$FORMATS)" | tee -a "$OUT/run.log"; continue ;; esac
  for r in $(seq 1 "$N"); do
    bash "$M" "$PORT" tools/call '{"name":"move_to","arguments":{"x":384,"y":0.5,"z":704}}' > /dev/null
    for i in $(seq 1 20); do bash "$M" "$PORT" tools/call '{"name":"get_player_state","arguments":{}}' | grep -q 'isPlayerStandingOnScene\\": true' && break; sleep 2; done
    sleep 3
    echo "== $id rep$r format $fmt spawn $spawn $(date +%T)" | tee -a "$OUT/run.log"
    res=$(bash "$M" "$PORT" tools/call "{\"name\":\"run_locomotion_suite\",\"arguments\":{\"suite\":\"$file\",\"repeats\":1,\"spawn\":\"$spawn\",\"input\":\"component\",\"dt\":\"real\",\"animations\":false,\"out\":\"$OUT/rep$r/$id\"}}")
    echo "$res" | grep -Eq 'state[^a-z]+running' || { echo "did not start: $res" | tee -a "$OUT/run.log"; continue; }
    while :; do
      s=$(bash "$M" "$PORT" tools/call '{"name":"get_locomotion_status","arguments":{"waitSec":25}}')
      echo "$s" | grep -Eq 'state[^a-z]+completed' && break
      echo "$s" | grep -Eq 'state[^a-z]+(cancelled|idle)' && { echo "stopped: $s" | tee -a "$OUT/run.log"; break; }
    done
    echo "$s" | grep -Eo 'runsDone[^,]*,[^,]*runsTotal[^,]*|errors[^]]*]' | tee -a "$OUT/run.log"
  done
done
