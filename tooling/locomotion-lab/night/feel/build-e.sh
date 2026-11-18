#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# pkg-E = HEAD (all fixes committed); re-serve the tree's movement scene (glide turn limit is in the scene).
set -u
L=$LAB; cd $L; R=$REPO; PKG=$R/rendering/bevy-explorer/source/deploy/web/engine/pkg
bash bevy-drive/serve-local-scene.sh stop >/dev/null 2>&1; bash bevy-drive/serve-local-scene.sh start 2>&1 | grep -E 'VERIFY|head' | tail -2
bash bevy-drive/build-engine-wasm.sh > logs/feel-build-E.log 2>&1 || { echo "E build FAILED"; exit 1; }
rm -rf night/feel/pkg-E && cp -r $PKG night/feel/pkg-E && echo "E built $(git -C $R rev-parse --short HEAD)"; echo BUILD-E-DONE
