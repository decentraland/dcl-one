#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# Rebuild only the engine wasm in place (deploy/web/engine/pkg) for the running dev server; vite serves it on reload.
# The engine step of .agent-work/wasm-dev.sh plus the sandbox-worker bundle (pkg/ must keep it).
set -euo pipefail
P=$(powershell -NoProfile -Command '[Environment]::GetEnvironmentVariable("Path","Machine")+";"+[Environment]::GetEnvironmentVariable("Path","User")')
export PATH="$PATH:$(cygpath -p "$P" | tr -d '\r')"
export LIBCLANG_PATH="C:\\Program Files\\LLVM\\bin"
cd $REPO/rendering/bevy-explorer/source
TC=nightly-2026-04-15
RUSTUP_TOOLCHAIN=$TC wasm-pack build --target web --out-dir ./deploy/web/engine/pkg --no-default-features --features="livekit,social"
rm -f ./deploy/web/engine/pkg/.gitignore
WASM_SIZE=$(wc -c < ./deploy/web/engine/pkg/webgpu_build_bg.wasm) && echo "{\"wasmSize\":${WASM_SIZE}}" > ./deploy/web/engine/pkg/manifest.json
pnpm dlx esbuild@0.28.1 ./deploy/web/engine/sandbox_worker.js --bundle --format=esm --log-level=error --outfile=./deploy/web/engine/pkg/sandbox_worker.bundle.js
ls -la ./deploy/web/engine/pkg
