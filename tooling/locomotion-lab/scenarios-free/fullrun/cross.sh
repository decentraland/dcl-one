#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# cross replay: r3s2 (recorded in B) in A on the running session, then swap to pkg-B, new session, r3s1 (recorded in A) in B.
L=$LAB; cd $L; F=$L/scenarios-free/fullrun
PKG=$REPO/rendering/bevy-explorer/source/deploy/web/engine/pkg
run() { bash bevy-drive/dc.sh console '/teleport 24 44' > /dev/null; sleep 8
  bash bevy-drive/dc.sh run "../scenarios-free/fullrun/replay-full.mjs {\"scenario\":\"$F/$1-full.scenario.json\",\"out\":\"$F/out/$1-in-$2.jsonl\"}" > $F/out/$1-in-$2.result.json 2>&1
  echo "DONE $1-in-$2 $(head -c 300 $F/out/$1-in-$2.result.json)"; }
mkdir -p $F/out
diff -rq night/feel/pkg-A $PKG > /dev/null && echo "pkg=A" || { echo "pkg is not A"; exit 1; }
run r3s2 A
bash bevy-drive/dc.sh quit > /dev/null 2>&1; sleep 5
rm -rf $PKG && cp -r night/feel/pkg-B $PKG
node bevy-drive/session.mjs --headed --guest-first --url 'http://localhost:5173/?baseDomain=decentraland.zone&realm=sdk7testscenes.dcl.eth&position=20,40&portables=http%3A%2F%2Flocalhost%3A8010' > logs/cross-B-session.log 2>&1 &
for i in $(seq 1 60); do grep -q listening logs/cross-B-session.log && break; sleep 3; done; sleep 20
echo "SESSION-B-READY $(date +%T)"
run r3s1 B
bash bevy-drive/dc.sh quit > /dev/null 2>&1; sleep 4
rm -rf $PKG && cp -r night/feel/pkg-A $PKG
echo "CROSS-END $(date +%T)"
