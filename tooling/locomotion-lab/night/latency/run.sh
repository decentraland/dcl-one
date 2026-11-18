#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# press -> first motion, from rest: one fresh headed session on engine pkg variant $1 (A|B), tag $2.
set -u
L=$LAB; cd $L
V=$1; T=$2; D=$L/night/latency/out/$T; mkdir -p $D
PKG=$REPO/rendering/bevy-explorer/source/deploy/web/engine/pkg
rm -rf $PKG && cp -r night/latency/pkg-$V $PKG
node bevy-drive/session.mjs --headed --guest-first --url 'http://localhost:5173/?baseDomain=decentraland.zone&realm=sdk7testscenes.dcl.eth&position=20,40&portables=http%3A%2F%2Flocalhost%3A8010' > logs/lat-session-$T.log 2>&1 &
for i in $(seq 1 60); do grep -q listening logs/lat-session-$T.log && break; sleep 3; done
sleep 25
bash bevy-drive/dc.sh console '/performance_state' | grep -o 'bevy-web-[0-9a-f]*' | head -1
bash bevy-drive/dc.sh run "probe-start.mjs {\"ms\":600,\"repeats\":${N:-20},\"tp\":\"20 40\",\"out\":\"r\",\"dir\":\"$D\"}" > $D/probe.json 2>&1
bash bevy-drive/dc.sh console '/movement_scene_replies' > $D/replies.txt 2>&1
bash bevy-drive/dc.sh quit > /dev/null 2>&1; sleep 5
node night/latency/sum.mjs night/latency/out/$T
