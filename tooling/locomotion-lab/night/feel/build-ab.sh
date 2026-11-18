#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# Build the blind-test pair from HEAD: A = HEAD, B = HEAD with the p90 gate also at the first poll. Re-serve the tree scene.
set -u
L=$LAB; cd $L
R=$REPO; F=$R/rendering/bevy-explorer/source/crates/scene_runner/src/movement_redispatch.rs; PKG=$R/rendering/bevy-explorer/source/deploy/web/engine/pkg
H=$(git -C $R rev-parse --short HEAD)
bash bevy-drive/serve-local-scene.sh stop >/dev/null 2>&1; bash bevy-drive/serve-local-scene.sh start 2>&1 | grep -E 'VERIFY|head' | tail -2
bash bevy-drive/build-engine-wasm.sh > logs/feel-build-A.log 2>&1 || { echo "A build FAILED"; exit 1; }
rm -rf night/feel/pkg-A && cp -r $PKG night/feel/pkg-A && echo "A built $H"
sed -i -f night/latency/gate-old.sed $F
bash bevy-drive/build-engine-wasm.sh > logs/feel-build-B.log 2>&1; rc=$?
git -C $R checkout -- rendering/bevy-explorer/source/crates/scene_runner/src/movement_redispatch.rs
[ $rc = 0 ] || { echo "B build FAILED"; exit 1; }
rm -rf night/feel/pkg-B && cp -r $PKG night/feel/pkg-B && echo "B built $H"
cmp -s night/feel/pkg-A/webgpu_build_bg.wasm night/feel/pkg-B/webgpu_build_bg.wasm && echo "WARNING A==B" || echo "A/B differ"
node -e "const a=Math.random()<.5?['A','B']:['B','A'];require('fs').writeFileSync('night/feel/mapping3.json',JSON.stringify({'1':a[0],'2':a[1]}))"; echo "mapping3 saved (hidden)"
git -C $R status --short -- rendering/bevy-explorer/source/crates; echo BUILD-AB-DONE
