#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# Reproducible T13 run: convert the clips, validate them, run the glTF validator.
# Usage: bash run.sh [extra clip stems for out/extra]
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="${SRC:-$UNITY_EXPLORER_DIR/Explorer/Assets/DCL/AvatarRendering/AvatarShape/Assets/Animations}"
SCENE="${SCENE:-$REPO/rendering/bevy-explorer/source/movement-scene/assets/animations}"
ENGINE="${ENGINE:-$REPO/rendering/bevy-explorer/source/crates/assets/src/assets/animations}"
TEMPLATE="${TEMPLATE:-$SCENE/Walk.glb}"
PY=(uv run --no-project --with numpy --with pyyaml python -I)
cd "$HERE"
rm -rf out/t13 out/identity
"${PY[@]}" convert.py --src "$SRC" --template "$TEMPLATE" --out out/t13 | tee out-convert.txt
"${PY[@]}" convert.py --src "$SRC" --template "$TEMPLATE" --out out/identity Walk Jog Run Idle Jog_Stop Double_Jump_Base_Right Double_Jump_Jog_Right Double_Jump_Run_Right | tee -a out-convert.txt
if [ "$#" -gt 0 ]; then "${PY[@]}" convert.py --src "$SRC" --template "$TEMPLATE" --out out/extra "$@"; fi
"${PY[@]}" validate.py --src "$SRC" --scene "$SCENE" --engine "$ENGINE" --t13 out/t13 --identity out/identity | tee out-validate.txt
for f in out/t13/*.glb out/identity/*.glb; do
  printf '%s: ' "$f"
  pnpm dlx @gltf-transform/cli@4.4.0 validate "$f" 2>&1 | grep -E -i 'error|warning|info|hint' | tr '\n' ' ' || true
  echo
done | tee out-gltf-validator.txt
