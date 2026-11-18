#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# Run a generated tier on the Unity Editor through MCP (play mode, MCP on 127.0.0.1:8123).
#   bash run_unity.sh <tier> [repeats=2] [out=traces/<tier>/unity-fixeddt]
# Refuses to start while another suite runs (never cancels it). Waits until done; prints the final status.
set -euo pipefail
tier=$1; repeats=${2:-2}
ROOT=$LAB
out=${3:-$ROOT/traces/$tier/unity-fixeddt}
spawn=${SPAWN:-32,0,32,0}  # scene centre; the generator keeps every scenario inside the scene from here
M="bash $ROOT/mcp.sh 8123"
status() { $M tools/call "{\"name\":\"get_locomotion_status\",\"arguments\":{\"waitSec\":${1:-0}}}"; }
state=$(status | grep -o '\\"state\\": \\"[a-z]*' | grep -o '[a-z]*$' || true)
[ -n "$state" ] || { echo "MCP not reachable on 8123"; exit 2; }
[ "$state" != running ] || { echo "a suite is already running; not touching it"; exit 3; }
$M tools/call "{\"name\":\"run_locomotion_suite\",\"arguments\":{\"suite\":\"$ROOT/compare/suites/$tier/unity\",\"repeats\":$repeats,\"spawn\":\"$spawn\",\"input\":\"component\",\"dt\":\"fixed\",\"animations\":false,\"out\":\"$out\"}}" \
  | grep -o '\\"status\\": \\"[^\\]*' || true
while :; do
  s=$(status 25 || true)
  st=$(echo "$s" | grep -o '\\"state\\": \\"[a-z]*' | grep -o '[a-z]*$' || true)
  done_=$(echo "$s" | grep -o '\\"runsDone\\": [0-9]*' | grep -o '[0-9]*$' || true)
  tot=$(echo "$s" | grep -o '\\"runsTotal\\": [0-9]*' | grep -o '[0-9]*$' || true)
  echo "$(date +%T) state=$st $done_/$tot"
  [ -n "$st" ] || { echo "MCP went away"; exit 4; }
  [ "$st" = running ] || break
done
echo "$s" | grep -o '\\"errors\\": \[[^]]*\]' | head -c 2000 || true
