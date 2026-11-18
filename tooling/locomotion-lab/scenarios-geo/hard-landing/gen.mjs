const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Hard landing suite (Kata z5qq hard landing and stun): node tooling/locomotion-lab/scenarios-geo/hard-landing/gen.mjs
import { pathToFileURL } from 'node:url'
const L = await import(pathToFileURL(LAB + '/scenarios-geo/geo-lib.mjs').href)
const { LEDGES, EDGE_X, NONE, move, tFor, vertical, r3, V } = L

const W = -90
const SPAWN_X = 134 // 4 m before the edge, as the ledge suite
const leave = (g) => r3(tFor(g, SPAWN_X - EDGE_X + 0.3))
const stunText = (v) => v.stun
  ? `top ${v.top} m > JumpHeightStun 8: STUN on landing for LongFallStunTime 0.75 s (MoveVelocity zeroed, ApplyVelocityStun.cs; jump still allowed)`
  : `top ${v.top} m <= 8: no stun`
const subs = []

for (const h of [10, 4.7]) {
  const { zMid } = LEDGES.find((l) => l.h === h)
  const sc = []
  const add = (id, what, g, changes, presses, land, extra = '') => {
    const v = vertical(presses, g, { h, leave: leave(g), T: 8 })
    if (typeof changes === 'function') changes = changes(v)
    const end = Math.max(...changes.map(([t]) => t), ...presses.map(([t, d]) => t + d), v.land ?? 0)
    sc.push({ id, yaw: W, duration: r3(end + 1.5), what, changes, presses,
      expect: `${v.text}; ${stunText(v)}${extra}`, legs: [[W, V[g] * end + 8 * 1.5 + 1]] })
    return v
  }
  const tag = `h${h}`
  // walk-offs with W held through the landing: the stun shows as zero horizontal speed for 0.75 s
  for (const g of h === 10 ? ['walk', 'jog', 'run'] : ['jog']) {
    const v = vertical([], g, { h, leave: leave(g), T: 8 })
    add(`hl-${tag}-${g}-walkoff-hold`, `${g} W off the ${h} m ledge, W held to 1.5 s after landing`, g,
      [[0, move(g)], [r3(v.land + 1.5), NONE]], [], v.land, h === 10 ? `; W held: speed 0 from landing ${v.land.toFixed(2)} to ~${(v.land + 0.75).toFixed(2)} s, then ${V[g]} m/s` : '')
  }
  if (h === 10) {
    const g = 'jog', tl = leave(g)
    const v0 = vertical([], g, { h, leave: tl, T: 8 })
    // no input at the landing, W again 0.05 s after it: first motion after the stun
    add(`hl-${tag}-jog-release-air-W-after`, 'jog off, W released 0.3 s after leaving, W pressed again 0.05 s after the modelled landing and held 1.5 s', g,
      [[0, move(g)], [r3(tl + 0.3), NONE], [r3(v0.land + 0.05), move(g)], [r3(v0.land + 1.55), NONE]], [], v0.land,
      `; air speed decays toward 0 at air acceleration; after landing no motion until ~${(v0.land + 0.75).toFixed(2)} s`)
    // when can it jump after a hard landing (ApplyJump has no stun check)
    for (const d of [0.1, 0.4, 0.9]) {
      add(`hl-${tag}-jog-jump-after-land${d.toFixed(2)}`, `jog off, W held, tap jump ${d} s after the modelled landing (${v0.land.toFixed(2)} s)`, g,
        [[0, move(g)], [r3(v0.land + d + 1.2), NONE]], [[r3(v0.land + d), 0.1]], v0.land,
        `; the jump fires at once (a grounded jump; horizontal stays 0 until the stun ends ~${(v0.land + 0.75).toFixed(2)} s)`)
    }
    // higher than 10 m through the air jump
    add(`hl-${tag}-jog-airjump`, 'jog off, tap jump 0.25 s after leaving (air jump, +2 m), W held to landing + 1.5 s', g,
      (v) => [[0, move(g)], [r3(v.land + 1.5), NONE]], [[r3(tl + 0.25), 0.1]], null)
    add(`hl-${tag}-jog-edgejump-airjump`, 'jog, ground jump 0.08 s before the modelled leave, air jump 0.35 s later (near the apex), W held to landing + 1.5 s', g,
      (v) => [[0, move(g)], [r3(v.land + 1.5), NONE]], [[r3(tl - 0.08), 0.1], [r3(tl + 0.27), 0.1]], null)
  } else {
    // around the 8 m threshold: a 4.7 m ledge plus a ground jump plus the air jump
    for (const g of ['jog', 'run']) {
      const tl = leave(g)
      add(`hl-${tag}-${g}-edgejump-airjump`, `${g}, ground jump 0.08 s before the modelled leave, air jump 0.35 s later, W held to landing + 1.5 s (fall near the 8 m threshold)`, g,
        (v) => [[0, move(g)], [r3(v.land + 1.5), NONE]], [[r3(tl - 0.08), 0.1], [r3(tl + 0.27), 0.1]], null)
    }
    const tl = leave('jog')
    add(`hl-${tag}-jog-airjump-late`, 'jog off, air jump 0.3 s after leaving, W held to landing + 1.5 s', 'jog',
      (v) => [[0, move('jog')], [r3(v.land + 1.5), NONE]], [[r3(tl + 0.3), 0.1]], null)
  }
  subs.push({ sub: tag, spawn: [SPAWN_X, h, zMid], scenarios: sc,
    note: `On the ${h} m ledge (x 130..140, z ${zMid - 2}..${zMid + 2}), 4 m from the west edge, facing west; landing on the open track.` })
}

const header = `Hard landing suite: walk/jog/run off the 10 m ledge with W held (stun visible as zero speed), no input at the landing
then W, jump at 0.1/0.4/0.9 s after landing, drops above 10 m through the air jump; on the 4.7 m ledge the jog walk-off
(no-stun control) and ground jump + air jump around the 8 m threshold.
Kata: z5qq "TASK: locomotion — жёсткое приземление и стан как в Unity Explorer"; air jump rules from 8840.

Geometry (layout.ts/course.ts at 04e0978): ledge 10 m x 130..140, z 32..36; ledge 4.7 m z 26..30; west of x 130 flat
strip and open track (no colliders). A run off 10 m lands ~14 m out (x ~116); every path stays on the track.

Unity behaviour ($UNITY_EXPLORER_DIR/Explorer/Assets/DCL/Character/CharacterMotion/...):
- Systems/StunCharacterSystem.cs: TopUngroundedHeight = y on each grounded frame and at each turn from rising to
  falling (GravityVelocity.y >= 0 -> < 0); on the first grounded frame, a drop TopUngroundedHeight - y >
  JumpHeightStun (asset 8; code default 10) stuns for LongFallStunTime 0.75 s; gliding resets the height.
  So a walk-off from 10 m stuns (drop 10), from 4.7 m does not; an air jump counts from its own apex.
- Velocity/ApplyVelocityStun.cs (from Systems/InterpolateCharacterSystem.cs): MoveVelocity = 0 every frame while stunned;
  gravity/jump velocity untouched and ApplyJump.cs has no stun check, so a jump during the stun should go straight up.
- Animation: AnimationStatesLogic.cs sets STUNNED; IK off while stunned (FeetIKSystem.cs:113). Not in the trace: the
  stun state is not in "extra" of either recorder yet (z5qq asks for it); read it from speed 0 with W held.
- #975 saw no stun from 20 m on Genesis Plaza; that drop was a placement 20 m up with no input. By the code above a
  placement does not raise TopUngroundedHeight (no grounded frame up there, and a fall from rest never turns from
  rising to falling), so the drop counted from the last ground (~0) and no stun is the expected result there, not
  proof that stun is off. Walk-offs here do set it (grounded on the ledge until the edge).`

L.writeSuite('hard-landing', subs, header, 7000)
