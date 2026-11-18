#!/usr/bin/env bash
# usage: mcp.sh <port> <method> [params-json]
port=$1; method=$2; params=${3:-{\}}
curl -s -m 120 -X POST "http://127.0.0.1:$port/unity-explorer-mcp" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$method\",\"params\":$params}"
