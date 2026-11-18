const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Ledge suite (Kata k7ag edge slip, 8840 double jump suite B): node tooling/locomotion-lab/scenarios-geo/ledge/gen.mjs
import { pathToFileURL } from 'node:url'
const L = await import(pathToFileURL(LAB + '/scenarios-geo/geo-lib.mjs').href)
const { LEDGES, STAIRS, EDGE_X, NONE, move, tFor, vertical, edgeClass, r2, r3, V } = L

const W = -90 // camera / facing west: off the ledge edge toward the open track
const SPAWN_X = 134 // 4 m run-up: run reaches 10 m/s after ~2.4 m
const LEAVE_PAST = 0.3 // the capsule (r 0.3) loses the ledge when its centre is ~0.3 m past the edge
const subs = []

// ---- A. one spawn per ledge height: walk-off, approach + release, coyote, air jump after walk-off ----
for (const { h, zMid } of LEDGES) {
  const sc = []
  const leave = (g) => r3(tFor(g, SPAWN_X - EDGE_X + LEAVE_PAST))
  for (const g of ['walk', 'jog', 'run']) {
    const tl = leave(g)
    const v = vertical([], g, { h, leave: tl, T: tl + 4 })
    const rel = r3(v.land + 0.7)
    sc.push({ id: `ledge-h${h}-${g}-walkoff`, yaw: W, duration: rel + 1.5,
      what: `${g} W off the ${h} m ledge (edge 4 m ahead), W held to 0.7 s after landing`,
      expect: `leaves ~${tl.toFixed(2)} s at ${V[g]} m/s, ${v.text}; ${v.stun ? `STUN (fall ${v.top} m > JumpHeightStun 8): MoveVelocity zeroed ${0.75} s after landing although W is held` : `no stun (fall ${v.top} m <= 8)`}; grounded velocity resumes instantly`,
      changes: [[0, move(g)], [rel, NONE]], legs: [[W, V[g] * rel + 0.3]] })
  }
  if (h <= 1) {
    // k7ag: approach the edge and release; the centre stops where it is released (Unity stops within a frame)
    for (const xr of [130.3, 130.15, 130.0, 129.85, 129.75]) {
      const d = r3(EDGE_X - xr), t = r3(tFor('walk', SPAWN_X - xr))
      sc.push({ id: `ledge-h${h}-walk-release-${d > 0 ? 'past' : d < 0 ? 'before' : 'at'}${Math.abs(d).toFixed(2)}`, yaw: W, duration: t + 4,
        what: `walk W, release at ${t.toFixed(2)} s with the centre ~${Math.abs(d).toFixed(2)} m ${d >= 0 ? 'past' : 'before'} the edge, idle 4 s`,
        expect: `stops at once (no smoothing in the recorded Unity stops), then ${edgeClass(d)}`,
        changes: [[0, move('walk')], [t, NONE]], legs: [[W, SPAWN_X - xr + 0.5]] })
    }
    const tj = r3(tFor('jog', SPAWN_X - EDGE_X))
    sc.push({ id: `ledge-h${h}-jog-release-at0.00`, yaw: W, duration: tj + 4,
      what: `jog W, release at ${tj.toFixed(2)} s with the centre over the edge, idle 4 s (one frame at 8 m/s = 0.13 m)`,
      expect: 'stops within a frame near the edge; centre <= ~0.22 m past it: stays, 0.22..0.3 m: slides off (steep contact), > 0.3 m: falls (ApplyEdgeSlip)',
      changes: [[0, move('jog')], [tj, NONE]], legs: [[W, SPAWN_X - EDGE_X + 1.5]] })
  }
  if (h === 2 || h === 4.7) {
    // coyote: JumpGraceTime 0.15 s = 8 ticks after the last grounded tick (ApplyJump.cs ComputeBonusFrames)
    const tl = leave('jog')
    for (const dp of [0, 0.06, 0.12, 0.18, 0.24]) {
      const p = r3(tl + dp)
      const v = vertical([[p, 0.1]], 'jog', { h, leave: tl, T: p + 4 })
      const rel = r3(v.land + 0.5)
      sc.push({ id: `ledge-h${h}-jog-coyote-p${dp.toFixed(2)}`, yaw: W, duration: rel + 1.5,
        what: `jog off the ${h} m ledge, tap jump ${dp.toFixed(2)} s after the modelled leave (${tl.toFixed(2)} s), W held to landing + 0.5 s`,
        expect: `${v.text} (coyote ground jump inside 8 ticks, else the double jump: 0.2 s hover then +2 m)${v.stun ? '; stun on landing' : ''}`,
        changes: [[0, move('jog')], [rel, NONE]], presses: [[p, 0.1]], legs: [[W, V.jog * rel + 1]] })
    }
  }
  if (h >= 2) {
    const tl = leave('jog'), p = r3(tl + 0.3)
    const v = vertical([[p, 0.1]], 'jog', { h, leave: tl, T: p + 5 })
    const rel = r3(v.land + 0.5)
    sc.push({ id: `ledge-h${h}-jog-airjump`, yaw: W, duration: rel + 1.5,
      what: `jog off the ${h} m ledge, tap jump 0.3 s after leaving (coyote gone): air jump, W held to landing + 0.5 s`,
      expect: `${v.text}; impulse max(8, |v|) along W at the launch; top ${v.top} m ${v.stun ? '> 8: STUN 0.75 s on landing' : '<= 8: no stun'}`,
      changes: [[0, move('jog')], [rel, NONE]], presses: [[p, 0.1]], legs: [[W, V.jog * rel + 1]] })
  }
  subs.push({ sub: `h${h}`, spawn: [SPAWN_X, h, zMid], scenarios: sc,
    note: `On the ${h} m ledge (x 130..140, z ${zMid - 2}..${zMid + 2}), 4 m east of its west edge; landing area: open track x < 128 (no colliders).` })
}

// ---- B. edge slip: stand with the capsule centre 0..0.40 m past an edge, no input, 4 s (k7ag) ----
// drops 0.3 and 0.4 m: west face of the first step of the 0.3 / 0.4 m stairs (step x 130..130.5, the next step starts
// at x 130.5, so the capsule, east extent <= 130.38, touches only the first step); 0.5 and 1 m: the ledges.
const EDGES = [
  { drop: 0.3, z: STAIRS[2].zMid, feat: 'stairs-0.3', where: 'first step of the 0.3 m stairs' },
  { drop: 0.4, z: STAIRS[4].zMid, feat: 'stairs-0.4', where: 'first step of the 0.4 m stairs (drop = EdgeSlipSafeDistance 0.4)' },
  { drop: 0.5, z: LEDGES[0].zMid, feat: 'ledge-0.5', where: '0.5 m ledge' },
  { drop: 1, z: LEDGES[1].zMid, feat: 'ledge-1', where: '1 m ledge' },
]
for (const e of EDGES) {
  for (let i = 0; i <= 8; i++) {
    const o = r2(i * 0.05)
    subs.push({ sub: `edge-d${e.drop}-o${o.toFixed(2)}`, spawn: [r3(EDGE_X - o), e.drop, e.z], edge: true, start: 'placed', allow: [e.feat],
      note: `${e.where}: centre ${o.toFixed(2)} m west of the edge x = 130, at the top height ${e.drop} m. settle 0: the Unity recording starts on the first grounded frame (a slide during a settle would be lost).`,
      scenarios: [{ id: `edge-d${e.drop}-o${o.toFixed(2)}-stand4`, yaw: W, settle: 0, duration: 4,
        what: `placed ${o.toFixed(2)} m past the ${e.drop} m edge, no input for 4 s`,
        expect: `${edgeClass(o)}${e.drop < 0.4 && o > 0.1 && o < 0.216 ? '; the 0.4 m safety ray hits the lower ground: no slip either way' : ''}`,
        changes: [], legs: [] }] })
  }
}

// ---- C. double jump suite B (8840): the dj-ledge scenarios at the named spawn ledge-4.7 (1 m from the edge) ----
// Same ids and press times as double-jump/scenarios-dj-ledge (recorded nowhere yet), facing west instead of south.
{
  const tl = r3(tFor('jog', 1 + LEAVE_PAST))
  const jog = move('jog')
  const sc = []
  const add = (id, what, presses) => {
    const v = vertical(presses, 'jog', { h: 4.7, leave: tl, T: 6 })
    sc.push({ id, yaw: W, duration: Math.max(r3(v.land + 1.5), 2.9), what, presses, changes: [[0, jog], [1.0, NONE]],
      expect: `${v.text}${v.stun ? '; STUN' : ''}`, legs: [[W, V.jog * 1.0 + 8 * 1.5]] })
  }
  add('dj-ledge-walkoff', `jog off the edge (1 m ahead, modelled leave ${tl.toFixed(2)} s), W released at 1.0 s, no press`, [])
  for (const t of [0.35, 0.45, 0.55, 0.65]) add(`dj-ledge-press${t.toFixed(2)}`, `jog off, tap at ${t} s: coyote ground jump within 8 ticks of leaving, else air jump`, [[t, 0.1]])
  add('dj-ledge-press0.90', 'jog off, tap at 0.9 s (falling, coyote gone): air jump (JumpCount forced to 1)', [[0.9, 0.1]])
  add('dj-ledge-press0.90-1.50', 'jog off, taps at 0.9 and 1.5 s: the second is past the air jump (ignored / glider prop)', [[0.9, 0.1], [1.5, 0.1]])
  add('dj-ledge-press0.45-1.00', 'jog off, taps at 0.45 and 1.0 s: coyote jump then air jump', [[0.45, 0.1], [1.0, 0.1]])
  subs.push({ sub: 'dj-near', spawn: [131, 4.7, LEDGES[4].zMid], scenarios: sc,
    note: 'Named spawn ledge-4.7 (131, 4.7, 28): 1 m from the edge, as scenarios-dj-ledge assumed at 77,-5. Unity air jump is on in this world (header double_jump); to tell coyote from an air jump without it, a separate launch with --double-jump false runs this sub-suite again (8840 comment).' })
}

const header = `Ledge suite: walk-off at walk/jog/run from every ledge, approach-and-release at the 0.5 and 1 m edges, coyote presses
(2 and 4.7 m), air jump after a walk-off (2/3/4.7/10 m), edge-slip placements (drops 0.3/0.4/0.5/1 m x centre offsets
0..0.40 m), and the 8840 ledge scenarios at the named spawn ledge-4.7.
Kata: k7ag "TASK: locomotion — край уступа (edge slip) как в Unity Explorer"; 8840 "TASK: locomotion — двойной прыжок как
в Unity Explorer" (suite B); the 10 m walk-offs also feed z5qq (hard landing).

Geometry (layout.ts/course.ts at 04e0978): ledges x 130..140, 4 m wide, z 2/8/14/20/26/32 (+4), tops 0.5/1/2/3/4.7/10,
vertical west face at x = 130; west of it a 2 m strip (x 128..130) and the open track (x < 128), both flat with no
colliders, so every walk-off lands on flat ground. Stairs lanes 0.3 and 0.4 m: z 48..51 and 56..59, first step x 130..130.5.

Unity behaviour this suite probes ($UNITY_EXPLORER_DIR/Explorer/Assets/DCL/Character/CharacterMotion/...):
- Edge slip, Velocity/ApplyEdgeSlip.cs: only while grounded; sphere cast (r 0.3) down from the capsule centre; no slip
  if the hit point is within NoSlipDistance 0.1 m of the centre (:43); IsOnASteepSlope when the hit normal is steeper
  than slopeLimit 46 (:52, CharacterObject.prefab m_SlopeLimit 46): at a corner the normal tilts ~asin(d/0.3), so a
  slide needs d > ~0.22 m; when not steep, a 0.4 m ray down from the feet (EdgeSlipSafeDistance) ends the check
  (:63), and either way gravity stays vertical (Velocity/ApplyGravity.cs:20 uses GravityDirection only when steep).
  A steep contact turns gravity along the slope (ApplyEdgeSlip.cs:71) and Systems/InterpolateCharacterSystem.cs moves
  by SlopeGravity, which grows by g per second along that direction (ApplyGravity.cs:48-49): a ~g slide off the edge.
  EdgeSlipSpeed (asset 2) is not read by any code.
- Coyote: Velocity/ApplyJump.cs ComputeBonusFrames, JumpGraceTime 0.15 -> 8 ticks of 0.02 s; after it a press in the
  air is the air jump (AirJumpCount 1, 0.2 s hover, +2 m, impulse max(8, |v|) along input), see double-jump/PLAN.md.
- Stun: Systems/StunCharacterSystem.cs: on the grounded frame, if the highest airborne y (last turn from rising to
  falling, else the last grounded y) is more than JumpHeightStun 8 m above it: stunned for LongFallStunTime 0.75 s,
  Velocity/ApplyVelocityStun.cs zeroes MoveVelocity (horizontal); jumps are not blocked by the stun.
- Air control: Velocity/ApplyCharacterMovementVelocity.cs: grounded velocity = target at once; airborne it moves
  toward the target at AirAcceleration 15..20 m/s^2.
Bevy start (edge-* sub-suites): by default /movement_trace starts only once the player stood still, grounded and within
0.02 m of the spawn, and a sliding placement fails after 5 spawns ("the player does not stay at the spawn"). These
sub-suites run with --start placed (spawns.tsv column 3, "start":"placed" in the Bevy line): one placement, t = 0 on the
first grounded frame settle s after it, wherever the player is, as the Unity recorder starts (needs an engine build
with the option; the trace header then has extra.start "placed").`

L.writeSuite('ledge', subs, header, 3000)
