#!/usr/bin/env bash
# usage: unity-shot.sh <out.jpg>  — MCP screenshot from running Unity Explorer (port 8123)
out=$1
curl -s -m 60 -X POST "http://127.0.0.1:8123/unity-explorer-mcp" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"screenshot","arguments":{"maxWidth":1280,"worldOnly":true}}}' \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const c=j.result.content;const im=c.find(x=>x.type==="image");const t=c.find(x=>x.type==="text");require("fs").writeFileSync(process.argv[1],Buffer.from(im.data,"base64"));console.log(t?t.text:"ok")})' "$out"
