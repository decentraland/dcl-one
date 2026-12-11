#!/usr/bin/env bash
# One JSON-RPC call to a running unity-explorer's MCP server (started with --debug --mcp).
#
#   bash tooling/camera-parity/unity/mcp.sh <method> [params-json]
#   bash tooling/camera-parity/unity/mcp.sh tools/list
#   bash tooling/camera-parity/unity/mcp.sh tools/call '{"name":"get_locomotion_status","arguments":{"waitSec":0}}'
#   bash tooling/camera-parity/unity/mcp.sh tools/call '{"name":"set_camera_mode","arguments":{"mode":"third_person"}}'
#
# MCP_PORT picks the port (8123 by default).
set -euo pipefail
method=${1:?usage: mcp.sh <method> [params-json]}
params=${2:-'{}'}
curl -s -m 120 -X POST "http://127.0.0.1:${MCP_PORT:-8123}/unity-explorer-mcp" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$method\",\"params\":$params}"
echo
