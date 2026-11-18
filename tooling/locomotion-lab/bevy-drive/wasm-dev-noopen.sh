#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# Copy of ../../wasm-dev.sh for agents: the dev server WITHOUT opening a browser tab; SKIP_ENGINE=1 reuses the built wasm.
set -euo pipefail
P=$(powershell -NoProfile -Command '[Environment]::GetEnvironmentVariable("Path","Machine")+";"+[Environment]::GetEnvironmentVariable("Path","User")')
# append, not prepend: System32\bash.exe (WSL) must not shadow Git Bash for npm/npx shims
export PATH="$PATH:$(cygpath -p "$P" | tr -d '\r')"
export LIBCLANG_PATH="C:\\Program Files\\LLVM\\bin"
cd $REPO/rendering/bevy-explorer/source
TC=nightly-2026-04-15

if [ "${SKIP_ENGINE:-0}" != 1 ]; then  # SKIP_ENGINE=1 reuses built wasm
  echo "== ts-bindings"
  ./scripts/gen-ts-bindings.sh
  echo "== engine wasm"
  RUSTUP_TOOLCHAIN=$TC wasm-pack build --target web --out-dir ./deploy/web/engine/pkg --no-default-features --features="livekit,social"
  rm -f ./deploy/web/engine/pkg/.gitignore
  WASM_SIZE=$(wc -c < ./deploy/web/engine/pkg/webgpu_build_bg.wasm) && echo "{\"wasmSize\":${WASM_SIZE}}" > ./deploy/web/engine/pkg/manifest.json
  echo "== scene wasm"
  RUSTUP_TOOLCHAIN=$TC wasm-pack build crates/dcl_scene_wasm --target web --out-dir ../../deploy/web/engine/pkg-scene --no-default-features
  rm -f ./deploy/web/engine/pkg-scene/.gitignore
fi
echo "== sandbox worker"
pnpm dlx esbuild@0.28.1 ./deploy/web/engine/sandbox_worker.js --bundle --format=esm --log-level=error --outfile=./deploy/web/engine/pkg/sandbox_worker.bundle.js
if [ "${SKIP_INSTALL:-0}" != 1 ]; then  # SKIP_INSTALL=1 keeps node_modules (and package*.json) as they are
echo "== npm install"
(cd react-web && npm install)
(cd react-web/bridge-scene && npm install)
fi
echo "== dev server"
cd react-web && npm run dev  # no --open: no tab in the user's browser
