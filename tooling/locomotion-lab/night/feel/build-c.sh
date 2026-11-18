#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# pkg-C = HEAD + uncommitted recorder patch + yaw-flicker fix (yzm5) + crossfade fix (eqa9). Patches are reversed after the build.
set -u
L=$LAB; cd $L; R=$REPO; PKG=$R/rendering/bevy-explorer/source/deploy/web/engine/pkg
Y=$L/yaw-flicker/fix.patch; C=$L/animation/crossfade/fix.patch
git -C $R apply $Y && git -C $R apply $C || { echo "apply FAILED"; exit 1; }
bash bevy-drive/build-engine-wasm.sh > logs/feel-build-C.log 2>&1; rc=$?
git -C $R apply -R $C; git -C $R apply -R $Y
[ $rc = 0 ] || { echo "C build FAILED (logs/feel-build-C.log)"; cp -r night/feel/pkg-A/. $PKG/ 2>/dev/null; exit 1; }
rm -rf night/feel/pkg-C && cp -r $PKG night/feel/pkg-C && echo "C built $(git -C $R rev-parse --short HEAD)+yaw+crossfade"
rm -rf $PKG && cp -r night/feel/pkg-A $PKG
git -C $R status --short -- rendering/bevy-explorer | grep -v generated; echo BUILD-C-DONE
