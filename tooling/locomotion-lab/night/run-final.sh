#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# Night final live set on the patched build (redispatch + glide + wall-hover, uncommitted on 39a0f3a4e).
set -u
L=$LAB; cd $L
for s in S0-smoke S1-horizontal-60 S2-horizontal-30-144 S3-jumps-60 S3-dj-60; do
  node bevy-drive/stage.mjs stages/$s --engine-sha 39a0f3a4e > logs/night3-$s.log 2>&1
  echo "$s exit $? $(grep -E '^STAGE' logs/night3-$s.log | cut -c1-90) $(date +%T)"
done
node bevy-drive/session.mjs --headed --guest-first --url 'http://localhost:5173/?baseDomain=decentraland.zone&realm=sdk7testscenes.dcl.eth&position=20,40&portables=http%3A%2F%2Flocalhost%3A8010' > logs/night3-session.log 2>&1 &
for i in $(seq 1 60); do grep -q listening logs/night3-session.log && break; sleep 3; done
sleep 20
bash bevy-drive/dc.sh console '/performance_state' | grep -o 'bevy-web-[0-9a-f]*' | head -1
export OUT=$L/traces/geo-bevy-night-patched; w=true
for s in stairs slopes ledge wall hard-landing; do
  WARMUP=$w bash scenarios-geo/run-bevy.sh $s > logs/night3-geo-$s.log 2>&1; w=false
  echo "$s $(find traces/geo-bevy-night-patched/$s -name '*.jsonl' | wc -l) files $(date +%T) $(bash bevy-drive/dc.sh console '/movement_scene_replies' | grep -o 'missRate[^,]*,\|redispatch[^]]*]\|tickP90[^,]*' | head -3 | tr '\n' ' ')"
done
bash bevy-drive/dc.sh run "suite.mjs {\"scenarios\":\"$L/glider/scenarios-glide\",\"fps\":[60],\"repeats\":2,\"spawn\":\"64,0,52\",\"base\":[20,40],\"warmup\":false,\"out\":\"$L/traces/bevy-glide-night-patched/glide\"}" > logs/night3-glide.log 2>&1
echo "glide $(ls traces/bevy-glide-night-patched/glide | wc -l) files $(date +%T)"
bash bevy-drive/dc.sh quit > /dev/null 2>&1; sleep 5
node stages/S5-cpu/run.mjs --engine-sha 39a0f3a4e > logs/night3-S5-cpu.log 2>&1; echo "S5-cpu exit $? $(tail -3 logs/night3-S5-cpu.log | tr '\n' ' ') $(date +%T)"
