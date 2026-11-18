#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# make each modified file's line endings match its HEAD blob (attr -text: no conversion)
cd $REPO
for f in $(git diff --name-only -- rendering/bevy-explorer/source/crates rendering/bevy-explorer/source/movement-scene rendering/bevy-explorer/docs apps); do
  python - "$f" <<'PY'
import subprocess, sys
f = sys.argv[1]
head = subprocess.run(['git', 'show', 'HEAD:' + f], capture_output=True).stdout
crlf = b'\r\n' in head
s = open(f, 'rb').read().replace(b'\r\n', b'\n')
if crlf: s = s.replace(b'\n', b'\r\n')
open(f, 'wb').write(s)
PY
done
git diff --stat -- rendering/bevy-explorer apps | tail -20
