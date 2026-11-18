#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# bash ledge-wall/mkdbg.sh [src]: scenes/dbg = the tree's scene plus a DBG line per tick (LWDBG=1, see dbg.sh)
L=$LAB/ledge-wall
rm -rf $L/scenes/dbg; mkdir -p $L/scenes/dbg; cp ${1:-$REPO/rendering/bevy-explorer/source/movement-scene/src}/*.ts* $L/scenes/dbg/
cat >> $L/scenes/dbg/vertical.ts <<'X'
export function dbgEdge() { return { e: +onEdge, g: +grounded, ray: +groundRayDistance.toFixed(3), gd: +groundDistance.toFixed(3), y: +vstate.y.toFixed(3), vy: +vstate.vy.toFixed(2), st: vstate.step, lg: vstate.lastGroundedStep, jc: vstate.jumpCount, tr: vstate.triggerStep, tk: +jumpTracked, lp: +launchPending, rd: replyDelay, ft: +frameTime.toFixed(4), vp: +vpending.toFixed(4), stun: vstate.stunEndStep, top: +vstate.topY.toFixed(2) }; }
X
python - "$L/scenes/dbg/index.ts" <<'X'
import sys; p=sys.argv[1]
s=open(p,encoding='utf8').read()
s=s.replace("import { initStepCasts,","import { dbgEdge, initStepCasts,",1)
s=s.replace("  updateGroundProbes(velocity);\n  writeMovement();","  updateGroundProbes(velocity);\n  writeMovement();\n  if ((globalThis as any).LWDBG) console.log('DBG', tick, time.toFixed(3), playerPosition.x.toFixed(3), playerPosition.y.toFixed(3), JSON.stringify(dbgEdge()), velocity.x.toFixed(2), velocity.y.toFixed(2));")
open(p,'w',encoding='utf8').write(s)
X
