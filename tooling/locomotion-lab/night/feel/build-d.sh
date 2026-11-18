#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# pkg-D = pkg-C with the old p90 gate at the first poll (B's gate): isolates the first-poll re-dispatch (c85caafd9).
set -u
L=$LAB; cd $L; R=$REPO; PKG=$R/rendering/bevy-explorer/source/deploy/web/engine/pkg
F=$R/rendering/bevy-explorer/source/crates/scene_runner/src/movement_redispatch.rs
Y=$L/yaw-flicker/fix.patch; C=$L/animation/crossfade/fix.patch
git -C $R apply $Y && git -C $R apply $C || { echo "apply FAILED"; exit 1; }
cp $F /tmp/movement_redispatch.rs.bak; sed -i -f night/latency/gate-old.sed $F
grep -q "let _ = first_poll" $F || { echo "sed did not apply"; cp /tmp/movement_redispatch.rs.bak $F; git -C $R apply -R $C; git -C $R apply -R $Y; exit 1; }
bash bevy-drive/build-engine-wasm.sh > logs/feel-build-D.log 2>&1; rc=$?
cp /tmp/movement_redispatch.rs.bak $F; git -C $R apply -R $C; git -C $R apply -R $Y
[ $rc = 0 ] || { echo "D build FAILED (logs/feel-build-D.log)"; rm -rf $PKG && cp -r night/feel/pkg-A $PKG; exit 1; }
rm -rf night/feel/pkg-D && cp -r $PKG night/feel/pkg-D && echo "D built"
rm -rf $PKG && cp -r night/feel/pkg-A $PKG
cmp -s night/feel/pkg-C/webgpu_build_bg.wasm night/feel/pkg-D/webgpu_build_bg.wasm && echo "WARNING C==D" || echo "C/D differ"
node -e "const a=require('crypto').randomInt(2)?['C','D']:['D','C'];require('fs').writeFileSync('night/feel/mapping5.json',JSON.stringify({'1':a[0],'2':a[1]}))"; echo "mapping5 saved (hidden)"
git -C $R status --short -- rendering/bevy-explorer | grep -v generated; echo BUILD-D-DONE
