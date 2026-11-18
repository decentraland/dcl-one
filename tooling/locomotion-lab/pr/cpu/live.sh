#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# Live CPU for the PR: (1) S5 B on HEAD (pkg-E) vs stored upstream baseline, 2 rounds; (2) S5 B with pkg-C and pkg-D, 3 repeats each.
set -u
L=$LAB; cd $L; PKG=$REPO/rendering/bevy-explorer/source/deploy/web/engine/pkg; O=$L/traces/stages/pr-cpu
use() { rm -rf $PKG && cp -r night/feel/pkg-$1 $PKG; }
use E; echo "== HEAD E $(date +%T)"; node stages/S5-cpu/run.mjs --engine-sha 92f6f64ba --rounds 2 --out $O/E > $O-E.log 2>&1; echo "E rc=$? $(grep -E 'PASS|FAIL|WARN' $O-E.log | tail -3 | tr '\n' ' ')"
use C; echo "== C $(date +%T)"; node stages/S5-cpu/run.mjs --engine-sha 4447d9687 --repeats 3 --out $O/C > $O-C.log 2>&1; echo "C rc=$? $(grep -E 'PASS|FAIL|WARN' $O-C.log | tail -3 | tr '\n' ' ')"
use D; echo "== D $(date +%T)"; node stages/S5-cpu/run.mjs --engine-sha 4447d9687 --repeats 3 --out $O/D > $O-D.log 2>&1; echo "D rc=$? $(grep -E 'PASS|FAIL|WARN' $O-D.log | tail -3 | tr '\n' ' ')"
use E; echo "LIVE-CPU-END $(date +%T)"
