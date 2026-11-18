#!/bin/sh
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# old (orig-tree) vs new tools on the traces of the given stage dirs; outputs in night/replay-redispatch/cmp/
cd $LAB
SCENE=../../rendering/bevy-explorer/source/movement-scene/src
TSX=harness/node_modules/tsx/dist/cli.mjs
mkdir -p night/replay-redispatch/cmp
for d in "$@"; do
  name=$(basename $d)
  case $name in
    S3-dj-*) tool=dj-stage.ts; args="check --scene $SCENE";;
    S3-jumps-*) tool=jump-replay-check.ts; args="$SCENE";;
    S0-*|S1-*|S2-*) tool=replay-check.ts; args="$SCENE";;
    *) continue;;
  esac
  for v in new orig; do
    root=.; [ $v = orig ] && root=night/replay-redispatch/orig-tree
    out=night/replay-redispatch/cmp/$name.$v.jsonl
    [ -s $out ] && continue
    node $TSX $root/harness/candidates/scratch-tools/$tool $args $d/*.jsonl > $out.tmp 2>&1 && mv $out.tmp $out
  done
  if cmp -s night/replay-redispatch/cmp/$name.new.jsonl night/replay-redispatch/cmp/$name.orig.jsonl; then echo "SAME $name"; else echo "DIFF $name"; fi
done
