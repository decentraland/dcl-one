#!/bin/bash
# Quick candidate table for S3 work: eval-cand.sh label=dir ...  (from tooling/locomotion-lab)
T=harness/node_modules/.bin/tsx
S3=traces/stages/S3-jumps-60-2026-11-16T16-47-05
for spec in "$@"; do
  l=${spec%%=*}; d=${spec#*=}
  j=$($T harness/jump.ts --no-validate --scenes $d 2>&1 | grep -E "^  [^ ]+/(udt|bevy) " | awk '{print $1"="$2}' | sed 's#.*/##' | tr '\n' ' ')
  s=$($T harness/candidates/scratch-tools/jump-sweep.ts --scenes $d --traces $S3 --with-profiles --quiet 2>&1 | grep "S3 sweep score" | sed -E 's/.*score vs Unity ([0-9.]+).*apex ([0-9.]+) \| p05-p95 width: airDist ([0-9.]+), airtime ([0-9.]+), apex ([0-9.]+).*/sweep=\1 apexFam=\2 wAirDist=\3 wAir=\4 wApex=\5/')
  v=$($T harness/candidates/scratch-tools/vjerk.ts $l=$d 2>&1 | head -1 | sed -E 's/.*rises ([0-9]+) \(max ([0-9.]+).*/vyRises=\1 max=\2/')
  h=$($T harness/run.ts --scene $d --modes bevy --no-validate 2>&1 | grep "SCORE mode=bevy" | sed -E 's/SCORE mode=bevy: ([0-9.]+).*/hz=\1/')
  c=$($T harness/candidates/scratch-tools/camjerk.ts $l=$d 2>&1 | grep " all " | awk '{s+=$6} END {print "dips="s}')
  echo "$l | jump $j| $s | $v | $h | $c"
done
