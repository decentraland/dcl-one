#!/usr/bin/env bash
set -euo pipefail

repo=${GITHUB_WORKSPACE:?}
scene="$repo/rendering/bevy-explorer/source/movement-scene"
winit='rendering/bevy-explorer/forks/winit'
bevy='rendering/bevy-explorer/forks/bevy'
patches="$repo/rendering/bevy-explorer/patches"

[[ ${CONTROLLER_TIMESTAMP:-} =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$ ]]
[[ ${CONTROLLER_CID:-} =~ ^baf[a-z2-7]{56}$ ]]
[[ ${CONTROLLER_GAME_SHA256:-} =~ ^[0-9a-f]{64}$ ]]

# The tracked pins name the normal source. Only this build redirects Cargo to the patched files.
python3 "$repo/tooling/patched-sources.py" --root "$repo" edit winit
git -C "$repo" apply --directory="$winit" "$patches/winit/same-frame-input.patch"
git -C "$repo" apply --directory="$winit" "$patches/winit/early-worker-w.patch"
python3 "$repo/tooling/patched-sources.py" --root "$repo" edit bevy
git -C "$repo" apply --directory="$bevy" "$patches/bevy/early-worker-w.patch"

# Compile the exact scheduling predicate used by the patched runner before the optimized build.
slot_test_dir=$(mktemp -d)
trap 'rm -rf -- "$slot_test_dir"' EXIT
slot_test_source="$repo/$bevy/crates/bevy_winit/src/early_key_slot.rs"
printf '#[path = "%s"] mod early_key_slot;\n' "$slot_test_source" > "$slot_test_dir/lib.rs"
rustc --edition 2021 --test "$slot_test_dir/lib.rs" -o "$slot_test_dir/test"
"$slot_test_dir/test"

corepack pnpm@12.21.0 --dir "$scene" install --frozen-lockfile --ignore-scripts
SCENE_EXPORT_TIMESTAMP="$CONTROLLER_TIMESTAMP" SCENE_EXPORT_EXACT_CONTROLLER="$CONTROLLER_CID" \
  corepack pnpm@12.21.0 --dir "$scene" run export-web

python3 - "$repo/rendering/bevy-explorer/source/deploy/web/movement-scene/static" <<'PY'
import base64
import hashlib
import json
import os
import re
import sys
from pathlib import Path

export = Path(sys.argv[1])
expected = os.environ['CONTROLLER_CID']
about = json.loads((export / 'MovementScene' / 'about').read_bytes())
urn = about['configurations']['scenesUrn']
if urn != [f'urn:decentraland:entity:{expected}?=&baseUrl=../']:
    raise SystemExit(f'Movement Controller export CID differs: {urn!r}')
entity = (export / expected).read_bytes()
cid = 'b' + base64.b32encode(b'\x01\x55\x12\x20' + hashlib.sha256(entity).digest()).decode().lower().rstrip('=')
if cid != expected:
    raise SystemExit(f'Movement Controller entity hashes to {cid}')
matches = [row['hash'] for row in json.loads(entity)['content'] if row['file'] == 'bin/game.js']
if len(matches) != 1 or re.fullmatch(r'baf[a-z2-7]+', matches[0]) is None:
    raise SystemExit('Movement Controller must name exactly one content-addressed JS bundle')
digest = hashlib.sha256((export / matches[0]).read_bytes()).hexdigest()
if digest != os.environ['CONTROLLER_GAME_SHA256']:
    raise SystemExit(f'Movement Controller bundle SHA-256 differs: {digest}')
with open(os.environ['GITHUB_ENV'], 'a', encoding='utf-8') as output:
    print(f'DCL_PRIVATE_SAME_FRAME_CONTROLLER={cid}', file=output)
PY
