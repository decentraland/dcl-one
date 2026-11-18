#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# bash anim-t7-t8/mkpatch.sh: patches/1-t7.patch (HEAD -> scenes/t7 src + clip renames/removals) and patches/2-t8.patch
# (-> the tree's movement-scene src), then checks they apply in order on HEAD with git apply --cached and equal the
# working tree's movement-scene (staged on a scratch index).
set -e
R=$REPO; W=$R/tooling/locomotion-lab/anim-t7-t8; M=rendering/bevy-explorer/source/movement-scene; P=$M/src; A=$M/assets/animations
export GIT_INDEX_FILE=$W/patches/tmp-index
rm -f $GIT_INDEX_FILE; git -C $R read-tree HEAD
base=$(git -C $R write-tree)
put_src() { for f in $1/*; do b=$(basename $f); h=$(git -C $R hash-object -w --path=$P/$b $f); git -C $R update-index --add --cacheinfo 100644,$h,$P/$b; done; }
# T7: src, the converted double-jump clips under the DoubleJump_ prefix, the old DoubleJump_*2 clips removed
put_src $W/scenes/t7
for g in Base Jog Run; do
  h=$(git -C $R rev-parse HEAD:$A/Double_Jump_$g.glb)
  git -C $R update-index --force-remove $A/Double_Jump_$g.glb $A/DoubleJump_${g}2.glb
  git -C $R update-index --add --cacheinfo 100644,$h,$A/DoubleJump_$g.glb
done
t7=$(git -C $R write-tree)
put_src $R/$P
t8=$(git -C $R write-tree)
git -C $R diff -M $base $t7 > $W/patches/1-t7.patch
git -C $R diff -M $t7 $t8 > $W/patches/2-t8.patch
for n in 1-t7 2-t8; do echo "$n.patch: $(grep -c '^[-+][^-+]' $W/patches/$n.patch) changed lines, $(wc -c < $W/patches/$n.patch) bytes"; done
# apply check
rm -f $GIT_INDEX_FILE; git -C $R read-tree HEAD
git -C $R apply --cached $W/patches/1-t7.patch; git -C $R apply --cached $W/patches/2-t8.patch
applied=$(git -C $R write-tree)
# expected: HEAD plus the working tree's movement-scene (clean filters applied)
rm -f $GIT_INDEX_FILE; git -C $R read-tree HEAD
git -C $R add -A -- $M
expected=$(git -C $R write-tree)
rm -f $GIT_INDEX_FILE; unset GIT_INDEX_FILE
echo "applied in order on HEAD: $applied; working tree movement-scene: $expected; equal: $([ "$applied" = "$expected" ] && echo yes || echo NO)"
