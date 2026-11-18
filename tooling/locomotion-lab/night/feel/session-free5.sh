#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# blind feel session: night/feel/session.sh <1|2> <tag> <minutes>  (variant from mapping5.json, hidden)
set -u
L=$LAB; cd $L
V=$(node -p "require('./night/feel/mapping5.json')['$1']"); T=$2; D=$L/night/feel/out/$T; mkdir -p $D
PKG=$REPO/rendering/bevy-explorer/source/deploy/web/engine/pkg
rm -rf $PKG && cp -r night/feel/pkg-$V $PKG
node bevy-drive/session.mjs --headed --guest-first --url 'http://localhost:5173/?baseDomain=decentraland.zone&realm=sdk7testscenes.dcl.eth&position=20,40&portables=http%3A%2F%2Flocalhost%3A8010' > logs/feel-session-$T.log 2>&1 &
for i in $(seq 1 60); do grep -q listening logs/feel-session-$T.log && break; sleep 3; done
sleep 20
echo "READY $T $(date +%T)"
bash bevy-drive/dc.sh run "../freeplay/record-free.mjs {\"minutes\":$3,\"out\":\"$D/play.jsonl\"}" > $D/record.json 2>&1
bash bevy-drive/dc.sh console '/movement_scene_replies' > $D/replies.txt 2>&1
bash bevy-drive/dc.sh quit > /dev/null 2>&1; sleep 4
echo "DONE $T $(ls $D/*.jsonl 2>/dev/null | wc -l) files $(date +%T)"
