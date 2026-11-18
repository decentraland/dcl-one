const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Wall suite (Kata v2kv jump into a wall and slide): node tooling/locomotion-lab/scenarios-geo/wall/gen.mjs
import { pathToFileURL } from 'node:url'
const L = await import(pathToFileURL(LAB + '/scenarios-geo/geo-lib.mjs').href)
const { WALL, R, NONE, move, tFor, vertical, r2, r3, V } = L

const S = 180, E = 90, NE = 45
const CONTACT_X = WALL.x0 - R // centre x when the capsule (incl. skin) touches the wall's west face
const strafeA = (g) => move(g, 0, -1) // camera south: A (left) = east, toward the wall, as in #975 (wall to the left)

/** v: vertical() of the presses; wallDist: centre distance to contact along the heading; tc: modelled contact time */
function airText(presses, g) {
  const v = vertical(presses, g, { T: 4 })
  const peak = Math.max(...L.sim(presses, L.JUMP_H[g], { T: 4 }).rows.map((r) => r.y))
  return { v, peak: r2(peak) }
}

function wallSub(sub, spawn, defs, note) {
  return { sub, spawn, scenarios: defs, allow: ['wall'], note }
}
const subs = []
const defs = { x146: [], x148: [], diag: [] }

// ---- 4 m from the wall face (x 146): the #975 step and its variants ----
{
  const d = CONTACT_X - 146
  const add = (id, what, gait, yaw, keys, presses, hold) => {
    const tc = r3(tFor(gait, d))
    const { v, peak } = airText(presses, gait)
    defs.x146.push({ id, yaw, duration: hold + 1.0, what, presses, changes: [[0, keys], [hold, NONE]],
      expect: `contact ~${tc.toFixed(2)} s (${gait} model; centre 3.62 m from contact); ${presses.length ? `jump ${v.text}, peak ~${peak} m (model at full gait speed; less if the speed is still building): in the air no wall code runs (ApplyWallSlide.cs:16 needs grounded), the CharacterController only blocks x, so height and airtime match the ctl- twin; ` : ''}on the ground against the wall MoveVelocity x0 head-on (WallSlideMaxMoveSpeedMultiplier 0; vel reads ~0, use pos)`,
      legs: [[E, d]] })
  }
  add('wall-975-A-tap0.2', '#975 v2kv step: camera south, hold A (east, toward the wall), Space 200 ms at 0.3 s, keep A 2 s after it', 'jog', S, strafeA('jog'), [[0.3, 0.2]], 2.5)
  add('wall-A-hold0.5', 'camera south, hold A toward the wall, jump held 0.5 s at 0.3 s, A to 2.5 s', 'jog', S, strafeA('jog'), [[0.3, 0.5]], 2.5)
  add('wall-A-nojump', 'camera south, hold A toward the wall 2 s, no jump (ground contact only)', 'jog', S, strafeA('jog'), [], 2.0)
  add('wall-W-jog-tap0.2', 'camera east, jog W at the wall, tap jump 0.2 s at 0.3 s, W to 2.5 s', 'jog', E, move('jog'), [[0.3, 0.2]], 2.5)
  add('wall-W-run-hold0.5', 'camera east, run W at the wall, jump held 0.5 s at 0.3 s, W to 2.5 s', 'run', E, move('run'), [[0.3, 0.5]], 2.5)
}
// ---- 2 m from the wall (x 148) ----
{
  const d = CONTACT_X - 148
  const tc = r3(tFor('jog', d))
  const add = (id, what, presses) => {
    const { v, peak } = airText(presses, 'jog')
    defs.x148.push({ id, yaw: S, duration: 3.5, what, presses, changes: [[0, strafeA('jog')], [2.5, NONE]],
      expect: `contact ~${tc.toFixed(2)} s (1.62 m); jump ${v.text}, peak ~${peak} m; airborne against the wall as the ctl- twin (no wall code in the air), grounded against it MoveVelocity x0`,
      legs: [[E, d]] })
  }
  add('wall2m-A-tap0.2', 'camera south, hold A toward the wall 2 m away, Space 200 ms at 0.3 s (contact around take-off)', [[0.3, 0.2]])
  add('wall2m-A-hold0.5', 'same, jump held 0.5 s at 0.3 s', [[0.3, 0.5]])
  add('wall2m-A-tap0.2-at0.05', 'same, Space 200 ms at 0.05 s, right after A (jump first, drift into the wall in the air)', [[0.05, 0.2]])
}
// ---- 45 deg into the wall (x 145, z 110, heading north-east) ----
{
  const along = (CONTACT_X - 145) / Math.SQRT1_2 // path to contact along the heading
  for (const [g, press, hold] of [['jog', 0.75, 2.0], ['run', 0.65, 1.9], ['jog', null, 2.0]]) {
    const tc = r3(tFor(g, along))
    const presses = press == null ? [] : [[press, 0.2]]
    const { v, peak } = airText(presses, g)
    const mult = 1 - Math.SQRT1_2 // lerp(1, 0, |dot(facing, normal)|) at 45 deg
    defs.diag.push({ id: `wall45-${g}-${press == null ? 'nojump' : 'tap0.2'}`, yaw: NE, duration: hold + 1.0, presses,
      changes: [[0, move(g)], [hold, NONE]],
      what: `camera north-east, ${g} W into the wall at 45 deg (contact ~${tc.toFixed(2)} s at z ~${r2(110 + CONTACT_X - 145)}), ${press == null ? 'no jump' : `Space 200 ms at ${press} s`}, W to ${hold} s`,
      expect: `${press == null ? '' : `jump ${v.text}, peak ~${peak} m, airborne slide along the wall at the blocked-x remainder (~${r2(V[g] * Math.SQRT1_2)} m/s north); `}grounded against the wall MoveVelocity x${r2(mult)} (ApplyWallSlide.cs:41-43): slides north at ~${r2(V[g] * mult * Math.SQRT1_2)} m/s`,
      legs: [[NE, along], [0, V[g] * (hold - tc) + 0.3]], bounds: { z1: WALL.z1 - R } })
  }
}

subs.push(wallSub('x146', [146, 0, 115], defs.x146, 'Flat ground 4 m west of the wall face (x 150, z 103..127, 3 m high), mid-wall. #975 used 4 m (start x 1, wall x -3).'))
subs.push(wallSub('x148', [148, 0, 115], defs.x148, 'Flat ground 2 m west of the wall face, mid-wall.'))
subs.push(wallSub('diag', [145, 0, 110], defs.diag, 'Flat ground 5 m west of the wall face, 7 m north of its south end; the 45 deg heading meets the wall at z ~114.6 and slides north (worst case Bevy at full speed: z <= 126.6).'))
// ---- control: the same scenarios with no wall (open track) ----
const ctl = [...defs.x146, ...defs.x148, ...defs.diag].map((s) => ({ ...s, id: `ctl-${s.id}`,
  what: `CONTROL, no wall: ${s.what}`, expect: 'same keys on open ground: the jump height, airtime and speeds the wall runs compare against',
  legs: [[s.yaw === S ? E : s.yaw, V[s.changes[0][1].sprint ? 'run' : 'jog'] * (s.changes[1][0] + 0.3)]], bounds: undefined }))
subs.push({ sub: 'control', spawn: [110, 0, 100], scenarios: ctl, note: 'Open track at x 110, z 100: every heading used (east, north-east) stays on flat open ground (worst case x <= 138 east, z <= 117 north-east).' })

const header = `Wall suite: the #975 v2kv step (strafe A into a wall with a 200 ms jump), held jump, 2 m start, jog/run W head-on,
45 deg approach, ground-only contact, and every one of them again on open ground (ctl-*) as the no-wall control.
Kata: v2kv "TASK: locomotion — прыжок в стену и скольжение по ней как в Unity Explorer".

Geometry (layout.ts/course.ts at 04e0978): wall x 150..150.5, z 103..127, 3 m high, alone in z 100.4..128 east of the
track (the slopes' plateau ends at z 100.4). Capsule contact at centre x ~149.62 (r 0.3 + skin 0.08). All runs stay in
z 103.4..126.6 along the wall; nothing goes east of the wall (scene edge x 160).
#975 (Genesis Plaza, 2026-11-16): Unity jumped into the wall to 1.9 m and slid down; Bevy (4bee668, old model) to 1.0 m
and dropped. The ctl-* runs separate the jump height itself (new defaults since c9b868f6c) from the wall's effect.

Unity behaviour ($UNITY_EXPLORER_DIR/Explorer/Assets/DCL/Character/CharacterMotion/...):
- Velocity/ApplyWallSlide.cs: only when grounded and Systems/InterpolateCharacterSystem.cs:94 saw a side collision; a
  capsule cast along the facing (WallSlideDetectionDistance 0.5) gives the wall normal; MoveVelocity x lerp(1,
  WallSlideMaxMoveSpeedMultiplier 0, |dot(facing, normal)|): 0 head-on, 0.29 at 45 deg. Skipped on slopes > MaxSlopeAngle 80.
- In the air nothing wall-specific runs: CharacterController.Move blocks the horizontal part, gravity/jump are as on
  open ground (Velocity/ApplyGravity.cs, ApplyJump.cs), so a "slide down the wall" is the normal fall while pushing.
- The trace's vel is MoveVelocity (input velocity), not the blocked motion: read speed against the wall from pos.
- Strafing: the avatar faces its move velocity (Velocity/ApplyThirdPersonRotation.cs, applied by Systems/RotateCharacterSystem.cs), so A with the camera south
  faces east, head-on into the wall.
- Jump: jog 1 m / run 1.5 m at full gait speed (ApplyJump.cs GetJumpHeight), held jump x0.5 gravity for 0.5 s; peaks
  in the expectations come from double-jump/unity-dj-sim.mjs at full speed.`

L.writeSuite('wall', subs, header, 6000)
