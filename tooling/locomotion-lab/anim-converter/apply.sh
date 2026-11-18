#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# Not run by the converter agent. Copies the T13 clips into the movement scene's content
# (tracked, Git LFS). Run only when the movement-scene owner is ready to take them.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
DST="$REPO/rendering/bevy-explorer/source/movement-scene/assets/animations"
cp -v "$HERE"/out/t13/*.glb "$DST"/
git -C $REPO add rendering/bevy-explorer/source/movement-scene/assets/animations/{Hard_Landing_Enter,Hard_Landing_Loop,Hard_Landing_Exit,turn_left,turn_right,Double_Jump_Base,Double_Jump_Jog,Double_Jump_Run}.glb
git -C $REPO lfs ls-files | grep -E 'Hard_Landing_(Enter|Loop|Exit)|turn_(left|right)|Double_Jump_(Base|Jog|Run)\.glb'
