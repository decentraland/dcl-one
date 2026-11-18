#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# bash ledge-wall/mkpatch.sh <name>:<snapshot> ...: patches/<name>.patch = previous snapshot (HEAD first) -> scenes/<snapshot>
# for movement-scene/src, then checks they apply in order on HEAD with git apply --cached (on a scratch index).
set -e
R=$REPO; L=$R/tooling/locomotion-lab/ledge-wall; P=rendering/bevy-explorer/source/movement-scene/src
mkdir -p $L/patches
export GIT_INDEX_FILE=$L/patches/tmp-index
rm -f $GIT_INDEX_FILE; git -C $R read-tree HEAD
prev=$(git -C $R write-tree)
for spec in "$@"; do
  name=${spec%%:*}; snap=${spec#*:}
  for f in $(git -C $R ls-files --with-tree=HEAD $P); do git -C $R update-index --force-remove $f; done
  for f in $L/scenes/$snap/*; do b=$(basename $f); h=$(git -C $R hash-object -w --path=$P/$b $f); git -C $R update-index --add --cacheinfo 100644,$h,$P/$b; done
  cur=$(git -C $R write-tree)
  git -C $R diff $prev $cur -- $P > $L/patches/$name.patch
  echo "$name.patch: $(grep -c '^[-+][^-+]' $L/patches/$name.patch) changed lines"
  prev=$cur
done
# apply check: in order on HEAD
rm -f $GIT_INDEX_FILE; git -C $R read-tree HEAD
for spec in "$@"; do git -C $R apply --cached $L/patches/${spec%%:*}.patch; done
final=$(git -C $R write-tree)
rm -f $GIT_INDEX_FILE; unset GIT_INDEX_FILE
echo "applied in order on HEAD; equals the last snapshot: $([ "$final" = "$prev" ] && echo yes || echo NO)"
