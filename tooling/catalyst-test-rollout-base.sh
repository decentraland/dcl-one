#!/usr/bin/env bash
# Render the incumbent's own DDL and migration ledger for a disposable test DB.
# The revision must be a trusted base commit. Build scripts execute locally.
set -euo pipefail
base=${1:?expected trusted base revision}
out=${2:?expected output directory}
revision=$(git rev-parse --verify --end-of-options "$base^{commit}")
mkdir -p "$out"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
git archive "$revision" -- schemas services/catalyst/db/build.rs | tar -x -C "$scratch"
rustc --edition 2024 "$scratch/services/catalyst/db/build.rs" -o "$scratch/render"
DCL_ONE_ROOT="$scratch" OUT_DIR="$out" "$scratch/render" >/dev/null
printf '%s\n' "$revision" > "$out/revision"
