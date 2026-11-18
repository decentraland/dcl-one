#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# run-unity.sh one sub-suite at a time; before each, put the player back at the track centre (scene 64,64 = world 384,704) and wait until on scene.
L=$LAB; M=$L/mcp.sh
for sub in "$@"; do
  bash $M 8123 tools/call '{"name":"move_to","arguments":{"x":384,"y":0.5,"z":704}}' > /dev/null
  for i in $(seq 1 20); do bash $M 8123 tools/call '{"name":"get_player_state","arguments":{}}' | grep -q 'isPlayerStandingOnScene\\": true' && break; sleep 2; done
  sleep 3
  bash $L/scenarios-free/run-unity.sh "$sub" || echo "FAILED $sub"
done
