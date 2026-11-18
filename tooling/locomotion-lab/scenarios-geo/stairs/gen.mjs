const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Stairs suite (step height, Kata dbxf locomotion epic; feeds 5974/k7ag context): node tooling/locomotion-lab/scenarios-geo/stairs/gen.mjs
import { pathToFileURL } from 'node:url'
const L = await import(pathToFileURL(LAB + '/scenarios-geo/geo-lib.mjs').href)
const { STAIRS, NONE, move, tFor, r3, V } = L

const E = 90, W = -90
const UP_X = 127 // 3 m before the first riser (x 130): run reaches 10 m/s after ~2.4 m
const UP_STOP = 133.3 // release with the centre 0.8 m onto the top step (x 132.5..134.5)
const DOWN_X = 134 // on the top step, 0.5 m from its east edge (capsule east extent 134.38 < 134.5)
const DOWN_STOP = 126 // release on the open track, 4 m past the foot
const WALK_CAP = 8
const subs = []

const upExpect = (r) => r < 0.35 ? `climbs every step at gait speed (riser ${r} < StepOffset 0.35: CharacterController.stepOffset set each frame, ApplySlopeModifier.cs:24)`
  : r === 0.35 ? 'EDGE: riser = StepOffset 0.35 (skin 0.08 and PhysX step rules decide); climbs or stops at the first riser'
  : `stops at the first riser (${r} > StepOffset 0.35), centre ~129.6; grounded against it ApplyWallSlide.cs scales MoveVelocity by 0 head-on, so vel reads ~0 while W is held`
const downExpect = (r, g) => {
  const ray = g === 'run' ? 0.55 : 0.45
  return r <= ray ? `stays grounded down every step: ApplySlopeModifier.cs snaps down when a ${ray} m ray (DownwardsSlope${g === "run" ? "Run" : "Jog"}RaycastDistance; walk uses the jog value) from the feet ahead hits the next step`
    : `riser ${r} > the ${ray} m snap ray: leaves the ground at each step (short falls), lands on the next`
}

for (const s of STAIRS) {
  const up = [], down = []
  for (const g of ['walk', 'jog', 'run']) {
    const tu = r3(Math.min(tFor(g, UP_STOP - UP_X), WALK_CAP))
    up.push({ id: `stairs-r${s.r}-up-${g}`, yaw: E, duration: tu + 1.5, changes: [[0, move(g)], [tu, NONE]],
      what: `${g} W up the ${s.r} m stairs from 3 m before the first riser, release at ${tu.toFixed(2)} s (centre ~${UP_STOP} on the top step)`,
      expect: upExpect(s.r), allow: [`stairs-${s.r}`],
      legs: [[E, (UP_STOP - UP_X) * 1.05 + 0.2]], bounds: { x1: 134.2 } })
    const td = r3(Math.min(tFor(g, DOWN_X - DOWN_STOP), WALK_CAP))
    down.push({ id: `stairs-r${s.r}-down-${g}`, yaw: W, duration: td + 1.5, changes: [[0, move(g)], [td, NONE]],
      what: `${g} W down the ${s.r} m stairs from the top step (${s.top} m), release at ${td.toFixed(2)} s (centre ~${DOWN_STOP}, on the track); only 1.5 m run-up before the first drop`,
      expect: downExpect(s.r, g), allow: [`stairs-${s.r}`],
      legs: [[W, V[g] * td + 0.5]] })
  }
  subs.push({ sub: `r${s.r}-up`, spawn: [UP_X, 0, s.zMid], scenarios: up,
    note: `Track, 3 m west of the ${s.r} m stairs (lane z ${s.zMin}..${s.zMin + 3}, top ${s.top} m at x 132.5..134.5), facing east.` })
  subs.push({ sub: `r${s.r}-down`, spawn: [DOWN_X, s.top, s.zMid], scenarios: down,
    note: `Top step of the ${s.r} m stairs (${s.top} m), 0.5 m from its east edge, facing west down the stairs.` })
}

const header = `Stairs suite: walk/jog/run up and down every riser lane (0.1/0.2/0.3/0.35/0.4/0.5/0.6 m).
Kata: the locomotion epic dbxf "EPIC: locomotion — ощущение передвижения как в Unity Explorer" (step height has no own
task); results also bear on k7ag "TASK: locomotion — край уступа (edge slip) как в Unity Explorer" (step edges).

Geometry (layout.ts/course.ts at 04e0978): lane i at z 40+4i .. +3 (1 m gaps), six steps rising east from x = 130:
step s spans x 130+0.5s .. +0.5 at height (s+1)*riser, the top step x 132.5..134.5 (2 m deep) at 6*riser
(0.6/1.2/1.8/2.1/2.4/3.0/3.6 m); the top's east face drops to flat ground (x 134.5..160, nothing there).
Up: spawn on the track x 127 (3 m run-up). Release at the modelled x 133.3; worst case (model distance x 1.05 + 0.2 m)
stays <= 133.8, before the top's east edge (centre limit 134.2). Down: spawn x 134 on the top step; release on the track.

Unity behaviour ($UNITY_EXPLORER_DIR/Explorer/Assets/DCL/Character/CharacterMotion/...):
- Up: Velocity/ApplySlopeModifier.cs:24 sets CharacterController.stepOffset = StepOffset 0.35 (CharacterControllerSettings
  .asset; the prefab's 0.3 is overwritten): risers 0.1..0.3 climb, 0.35 is the boundary, 0.4/0.5/0.6 block.
  Bevy: MAX_STEP_HEIGHT 0.5 (crates/common/src/dynamics.rs), so 0.4 and 0.5 are expected to differ.
- Blocked against a riser on the ground: Velocity/ApplyWallSlide.cs (grounded + side collision): MoveVelocity x
  lerp(1, WallSlideMaxMoveSpeedMultiplier 0, |dot(facing, normal)|) = 0 head-on.
- Down: ApplySlopeModifier.cs:33-47 casts a ray down from (feet + velocity*dt), length 0.45 m (walk, jog) or 0.55 m (run),
  and moves the avatar down onto the hit: risers up to that length stay grounded, larger ones fall per step.
  Disabled while jump is held, airborne or on a steep slope (:27).`

L.writeSuite('stairs', subs, header, 5000)
