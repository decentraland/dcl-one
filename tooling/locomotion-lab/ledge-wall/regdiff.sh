#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# bash ledge-wall/regdiff.sh <tagA> <tagB>: regression outputs equal modulo the scene label (tag, dir name) and spacing?
cd $LAB/ledge-wall/reg
norm() { sed -E "s/\b($2|head|src|in-tree)\b/X/g; s#ledge-wall/scenes/[^ /]+#X#g; s/scene=\S+/scene=X/; s/[ \t]+/ /g" "$1"; }
for f in dj.txt stun.txt jump.txt run.txt jump-sweep.txt dj-sweep.txt; do
  if diff <(norm $1/$f $1) <(norm $2/$f $2) > /dev/null; then echo "$f same"; else echo "$f DIFF: $(diff <(norm $1/$f $1) <(norm $2/$f $2) | grep -c '^[<>]') lines"; fi
done
