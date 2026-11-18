#!/bin/sh
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# usage: sweep.sh <scene dir> <label> '<constants json>' [modes]
cd $LAB
scene=$1; label=$2; c=$3; modes=${4:-bevy}
f=harness/tuning/p-$label.json
echo "{\"constants\": $c}" > $f
pnpm dlx tsx harness/run.ts --no-validate --modes $modes --scene $scene --params $f --json harness/tuning/r-$label.json > harness/tuning/o-$label.txt 2>&1 || { tail -20 harness/tuning/o-$label.txt; exit 1; }
node -e '
const r=require(process.argv[1]);for(const [m,v] of Object.entries(r.scores)){
const fam={};for(const x of v.rows){const k=x.scenario.slice(0,3)+" "+x.metric;(fam[k]=fam[k]||[]).push(x.nerr.toFixed(2))}
console.log(process.argv[2].padEnd(18),m.padEnd(6),v.score.toFixed(1).padStart(5),"|",Object.entries(fam).map(([k,a])=>k+" "+a.join("/")).join(", "))}' "$PWD/harness/tuning/r-$label.json" $label
