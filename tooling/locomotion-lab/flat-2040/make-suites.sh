#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# Builds the flat-reference suite folders under suites/ by copying the scenario files the old Unity references used
# (copies, not edits: regenerate the sources, then re-run this). Safe to re-run; it rebuilds suites/ from scratch.
#   h     scenarios-fps/                 (old ref traces/unity-standalone-realdt-empty/unity, 18 runs)
#   jump  scenarios-jump/ minus the 4 -on-unity and jump-jog-W-hop3-tap (those are in dj)  (old ref traces/unity-jump/unity)
#   dj    double-jump/scenarios-dj/      (old ref traces/unity-dj/unity, incl. the 1sx4 -on-unity, hop3-tap, jump-stand-buffer)
# core = the stage sets (S1-horizontal-60, S3-jumps-60, S3-dj-60) at 60 fps; rest = everything else.
set -eu
LOCO=$LAB
S="$LOCO/flat-2040/suites"
rm -rf "$S"; mkdir -p "$S"/{h-core,h-rest,jump-core,jump-rest,dj-core,dj-rest}
cp "$LOCO"/scenarios-fps/*__fps60.json "$S/h-core/"
cp "$LOCO"/scenarios-fps/*__fps30.json "$LOCO"/scenarios-fps/*__fps144.json "$S/h-rest/"
for f in "$LOCO"/scenarios-jump/*.json; do
  b=$(basename "$f")
  case "$b" in *-on-unity.json|jump-jog-W-hop3-tap.json) continue ;; esac
  if [ -f "$LOCO/stages/S3-jumps-60/scenarios/$b" ]; then cp "$f" "$S/jump-core/"; else cp "$f" "$S/jump-rest/"; fi
done
for f in "$LOCO"/double-jump/scenarios-dj/*.json; do
  b=$(basename "$f"); core=${b/__fps60/}
  if [ -f "$LOCO/stages/S3-dj-60/scenarios/$core" ]; then cp "$f" "$S/dj-core/"; else cp "$f" "$S/dj-rest/"; fi
done
for d in "$S"/*/; do printf '%s\t%s\n' "$(basename "$d")" "$(ls "$d" | wc -l)"; done
