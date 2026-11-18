#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# bash stairs-slopes/regdiff.sh <tagA> <tagB>: regression outputs equal modulo the scene label and spacing?
cd $LAB/stairs-slopes/reg
norm() { sed -E 's/\b(head|src|in-tree|C:\[^ ]*)\b/X/g; s/scene=\S+/scene=X/; s/[ \t]+/ /g' "$1"; }
for f in dj.txt stun.txt jump.txt run.txt jump-sweep.txt dj-sweep.txt; do
  if diff <(norm $1/$f) <(norm $2/$f) > /dev/null; then echo "$f same"; else echo "$f DIFF: $(diff <(norm $1/$f) <(norm $2/$f) | grep -c '^[<>]') lines"; fi
done
