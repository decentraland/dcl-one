#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# Replays free-play scenarios (format 2, camera track) in a running Unity Explorer through MCP
# (client started with --debug --mcp, built from the camera-track patch, in sdk7testscenes.dcl.eth
# standing in the "Locomotion Track" scene, base 20,40). One run_locomotion_suite call per entry,
# since the spawn is per suite; waits for each. Refuses to start while another suite runs.
#
#   bash run-unity.sh <segments.manifest | scenario.json> <out-dir> [spawn x,y,z,yaw]
#
# segments.manifest: diverge/segments.mjs output (id, spawn, file per entry). A single scenario needs
# the spawn: the converter's play.txt line has it (--spawn ...).
# Env: PORT (8123), INPUT (component: no window focus needed), DT (real), ANIMATIONS (false).
set -euo pipefail
src=$1; out=$2; spawn_arg=${3:-}
ROOT=$LAB
M="bash $ROOT/mcp.sh ${PORT:-8123}"
status() { $M tools/call "{\"name\":\"get_locomotion_status\",\"arguments\":{\"waitSec\":${1:-0}}}"; }
field() { grep -o "\\\\\"$1\\\\\": \\\\\"[a-z]*" | grep -o '[a-z]*$' || true; }

if [[ "$src" == *.manifest ]]; then
  entries=$(node -e 'for (const s of JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))) console.log(s.file + "|" + s.spawn)' "$src")
else
  [ -n "$spawn_arg" ] || { echo "a single scenario needs the spawn x,y,z,yaw (see its play.txt)"; exit 2; }
  entries="$(cd "$(dirname "$src")" && pwd -W 2>/dev/null || pwd)/$(basename "$src")|$spawn_arg"
fi

state=$(status | field state)
[ -n "$state" ] || { echo "MCP not reachable on ${PORT:-8123}"; exit 2; }
[ "$state" != running ] || { echo "a suite is already running; not touching it"; exit 3; }

while IFS='|' read -r file spawn; do
  [ -n "$file" ] || continue
  echo "$(date +%T) $file spawn $spawn"
  $M tools/call "{\"name\":\"run_locomotion_suite\",\"arguments\":{\"suite\":\"$file\",\"repeats\":1,\"spawn\":\"$spawn\",\"input\":\"${INPUT:-component}\",\"dt\":\"${DT:-real}\",\"animations\":${ANIMATIONS:-false},\"out\":\"$out\"}}" >/dev/null
  while :; do
    s=$(status 25 || true)
    st=$(echo "$s" | field state)
    [ -n "$st" ] || { echo "MCP went away"; exit 4; }
    [ "$st" = running ] || break
    echo "  $(date +%T) $(echo "$s" | field phase)"
  done
  echo "  $st; files: $(echo "$s" | grep -o '\\"path\\": \\"[^\\]*' | sed 's/.*"//' | tr '\n' ' ')"
  echo "$s" | grep -o '\\"errors\\": \[[^]]*\]' | grep -v '\[\]' | head -c 2000 || true
done <<< "$entries"
