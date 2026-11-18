#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# Regenerate patches/stairs.patch (HEAD -> scenes/stairs) and patches/slopes.patch (scenes/stairs -> working tree).
set -e
R=$REPO; L=$R/tooling/locomotion-lab/stairs-slopes; P=rendering/bevy-explorer/source/movement-scene/src
export GIT_INDEX_FILE=$L/patches/tmp-index
rm -f $GIT_INDEX_FILE; git -C $R read-tree HEAD
for f in $L/scenes/stairs/*.ts; do b=$(basename $f); h=$(git -C $R hash-object -w --path=$P/$b $f); git -C $R update-index --cacheinfo 100644,$h,$P/$b; done
git -C $R diff --cached HEAD -- $P > $L/patches/stairs.patch
git -C $R diff -- $P > $L/patches/slopes.patch
rm -f $GIT_INDEX_FILE
unset GIT_INDEX_FILE
git -C $R apply --cached --check $L/patches/stairs.patch && echo "stairs.patch applies on HEAD"
wc -l $L/patches/*.patch
