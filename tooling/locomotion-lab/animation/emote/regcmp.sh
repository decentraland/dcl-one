#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# bash animation/emote/regcmp.sh: every regall.sh output of tag emote-base vs emote-new, byte for byte after removing
# the labels that name the run (tag, scene dir, the scene label new/base, sweep timestamp). (from tooling/locomotion-lab)
cd $LAB
norm() {
  sed -E 's/emote-new/emote-base/g; s#scenes([/\\]+)new#scenes\1base#g; s/^new( |\/|:)/base\1/; s/(^|[ "])new\/(udt|bevy|ideal)/\1base\/\2/g; s/"at": "[^"]*"/"at": X/; s/ +/ /g' "$1"
}
n=0; d=0
for pair in "01d4/out/emote-base 01d4/out/emote-new" "ledge-wall/reg/01d4-emote-base ledge-wall/reg/01d4-emote-new" \
  "ft2f/sim/01d4-emote-base-re0 ft2f/sim/01d4-emote-new-re0" "ft2f/sim/01d4-emote-base-replay ft2f/sim/01d4-emote-new-replay"; do
  set -- $pair
  [ "$(cd $1 && find . -type f | wc -l)" = "$(cd $2 && find . -type f | wc -l)" ] || echo "file count differs: $1 $2"
  for f in $(cd $1 && find . -type f | sort); do
    n=$((n+1))
    if ! cmp -s <(norm $2/$f) <(norm $1/$f); then
      d=$((d+1)); echo "DIFF $1/$f"; diff <(norm $2/$f) <(norm $1/$f) | head -4
    fi
  done
done
echo "files $n, differing after label normalisation: $d"
