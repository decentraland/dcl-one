#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# Rebuild the engine wasm AND the scene-runtime wasm in place (deploy/web/engine/pkg, pkg-scene), plus the
# sandbox-worker bundle. The engine half of bevy-drive/wasm-dev-noopen.sh, without ts-bindings (they write tracked
# files under library/explorer-core/engine/generated; rerun them only when crates/system_api_types changes),
# without npm install (it rewrites react-web/bridge-scene/package*.json) and without a dev server.
# Both wasms link crates/common and crates/system_bridge, so a Rust change there needs both.
# Then start the dev server with: SKIP_ENGINE=1 SKIP_INSTALL=1 bash bevy-drive/wasm-dev-noopen.sh
# (a running dev server picks the new pkg up on page reload). Measured: engine ~4-6 min, scene wasm ~1-2 min.
set -euo pipefail
P=$(powershell -NoProfile -Command '[Environment]::GetEnvironmentVariable("Path","Machine")+";"+[Environment]::GetEnvironmentVariable("Path","User")')
export PATH="$PATH:$(cygpath -p "$P" | tr -d '\r')"
export LIBCLANG_PATH="C:\\Program Files\\LLVM\\bin"
cd $REPO/rendering/bevy-explorer/source
TC=nightly-2026-04-15
T0=$(date +%s)
echo "== engine wasm  (HEAD $(git -C $REPO log -1 --format='%h %s'))"
RUSTUP_TOOLCHAIN=$TC wasm-pack build --target web --out-dir ./deploy/web/engine/pkg --no-default-features --features="livekit,social"
rm -f ./deploy/web/engine/pkg/.gitignore
WASM_SIZE=$(wc -c < ./deploy/web/engine/pkg/webgpu_build_bg.wasm) && echo "{\"wasmSize\":${WASM_SIZE}}" > ./deploy/web/engine/pkg/manifest.json
T1=$(date +%s)
echo "== scene wasm"
RUSTUP_TOOLCHAIN=$TC wasm-pack build crates/dcl_scene_wasm --target web --out-dir ../../deploy/web/engine/pkg-scene --no-default-features
rm -f ./deploy/web/engine/pkg-scene/.gitignore
T2=$(date +%s)
echo "== sandbox worker"
pnpm dlx esbuild@0.28.1 ./deploy/web/engine/sandbox_worker.js --bundle --format=esm --log-level=error --outfile=./deploy/web/engine/pkg/sandbox_worker.bundle.js
echo "{\"head\":\"$(git -C $REPO rev-parse --short HEAD)\",\"engineSec\":$((T1 - T0)),\"sceneSec\":$((T2 - T1)),\"builtAt\":\"$(date -Iseconds)\"}" \
  | tee $LAB/bevy-drive/last-wasm-build.json
ls -la ./deploy/web/engine/pkg ./deploy/web/engine/pkg-scene
