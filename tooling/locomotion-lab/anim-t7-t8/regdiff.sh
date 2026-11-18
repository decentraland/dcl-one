#!/usr/bin/env bash
# bash anim-t7-t8/regdiff.sh <dirA> <dirB>: regression outputs equal modulo the scene label and spacing? (ledge-wall/regdiff.sh on two dirs)
norm() { sed -E "s/\b($2|head|src|in-tree|t7|t8|p4)\b/X/g; s#(ledge-wall|anim-t7-t8)/scenes/[^ /]+#X#g; s/scene=\S+/scene=X/; s/[ \t]+/ /g" "$1"; }
for f in dj.txt stun.txt jump.txt run.txt jump-sweep.txt dj-sweep.txt; do
  if diff <(norm $1/$f $(basename $1)) <(norm $2/$f $(basename $2)) > /dev/null; then echo "$f same"; else echo "$f DIFF: $(diff <(norm $1/$f $(basename $1)) <(norm $2/$f $(basename $2)) | grep -c '^[<>]') lines"; fi
done
