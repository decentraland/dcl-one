const LAB = decodeURIComponent(new URL('../../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Slopes suite (Kata 5974 slope sliding): node tooling/locomotion-lab/scenarios-geo/slopes/gen.mjs
import { pathToFileURL } from 'node:url'
const L = await import(pathToFileURL(LAB + '/scenarios-geo/geo-lib.mjs').href)
const { SLOPES, CREST_X, R, NONE, move, tFor, dFor, slopeMod, slopeY, r2, r3, V } = L

const E = 90, W = -90
const RUNUP = 3 // flat metres before the ramp foot (run reaches 10 m/s after ~2.4 m)
const UP_STOP = 149 // release target: centre 1 m onto the plateau (x 148..152)
const SAFE_X = 150.8 // never plan a release past this on the flat model (plateau east edge 152 - capsule - margin)
const TOP_X = 151.5 // plateau spawn, 0.5 m from its east edge
const DOWN_STOP = 126 // release on the open track
const CONTACT_Y = 1.5 // mid spawn: capsule touches the ramp at this height
const WALK_CAP = 8
const BEVY_MAX = 67.5 // MAX_CLIMBABLE_INCLINE = 1.5*PI/4 (crates/common/src/dynamics.rs; its comment says 60)
const rad = (d) => (d * Math.PI) / 180
const subs = []

const climb = (a) => a < 46 ? 'climbs' : a === 46 ? 'EDGE (= slopeLimit 46)' : 'blocked'
const upExpect = (a, g) => a < 46
  ? `climbs at ~${r2(V[g] * slopeMod(a))} m/s horizontal (SlopeVelocityModifier x${r2(slopeMod(a))} of ${V[g]}), onto the plateau`
  : a === 46 ? `EDGE: ramp = slopeLimit 46; climbs at ~${r2(V[g] * slopeMod(a))} m/s or is blocked at the foot`
  : 'blocked at the foot (CharacterController slopeLimit 46); the steep contact (IsOnASteepSlope) turns gravity down the ramp, so it slides back while W pushes'
const downExpect = (a, g) => a < 46
  ? `stays grounded down the ramp (snap ray ${g === 'run' ? 0.55 : 0.45} m) at ~${r2(V[g] * slopeMod(-a))} m/s horizontal (x${r2(slopeMod(-a))}), back to ${V[g]} on the flat`
  : a === 46 ? 'EDGE: grounded descent or a steep-slope slide'
  : 'over the crest the ramp is steep: no snap (ApplySlopeModifier.cs:27), airborne or sliding at ~g along it to the foot'

for (const s of SLOPES) {
  const { a, foot, zMid, zMin } = s
  const ramp = CREST_X - foot
  const climbable = a <= BEVY_MAX
  // ---- up from the track ----
  const upX = r3(foot - RUNUP)
  const up = []
  for (const g of ['walk', 'jog', 'run']) {
    const tUnity = tFor(g, RUNUP) + ramp / (V[g] * slopeMod(a)) + (UP_STOP - CREST_X) / V[g]
    let t = Math.max(tUnity, a > 46 ? tFor(g, RUNUP) + 1.0 : 0)
    if (climbable) t = Math.min(t, tFor(g, SAFE_X - upX)) // Bevy climbs to 67.5: keep its flat-speed path on the plateau
    t = r3(Math.min(t, WALK_CAP))
    up.push({ id: `slope-a${a}-up-${g}`, yaw: E, duration: t + 2, changes: [[0, move(g)], [t, NONE]],
      what: `${g} W up the ${a} deg ramp from 3 m before its foot (x ${foot}), release at ${t.toFixed(2)} s`,
      expect: upExpect(a, g), allow: [`slope-${a}`, 'plateau'],
      legs: [[E, dFor(g, t) * 1.05 + 0.2]], bounds: climbable ? { x1: 151.5 } : undefined })
  }
  subs.push({ sub: `a${a}-up`, spawn: [upX, 0, zMid], scenarios: up,
    note: `Flat ground 3 m west of the ${a} deg ramp foot (x ${foot}), lane z ${zMin}..${r3(zMin + 2.4)}, facing east. Unity: ${climb(a)}; Bevy (max ${BEVY_MAX}): ${climbable ? 'climbs' : 'blocked'}.` })

  // ---- placed on the ramp (contact at 1.5 m) ----
  const px = CREST_X - CONTACT_Y / Math.tan(rad(a))
  const fx = r3(px - R * Math.sin(rad(a)))
  const fy = r3(CONTACT_Y + R * Math.cos(rad(a)) - R + 0.05)
  const lift = r3(fy - slopeY(s, fx))
  const slideT = r2(Math.sqrt((2 * CONTACT_Y / Math.sin(rad(a))) / 10))
  const mid = [{ id: `slope-a${a}-stand4`, yaw: E, settle: 0, duration: 4, changes: [], legs: [],
    what: `placed on the ${a} deg ramp (capsule touching it 1.5 m up), no input for 4 s`,
    expect: a < 46 ? 'stays (normal <= slopeLimit 46: not steep; ApplyEdgeSlip.cs:63 safety ray hits the ramp)'
      : a === 46 ? 'EDGE: normal = slopeLimit 46 (float decides), stays or slides'
      : `slides down: gravity along the ramp growing at g (ApplyGravity.cs:22-27, 48-49), ~${slideT} s to the foot if it stays in contact${a >= 60 ? '; may never read grounded (contact almost vertical): Unity then waits up to 5 s extra in Settling before t = 0' : ''}`,
    allow: [`slope-${a}`] }]
  if (a <= 46) {
    mid.push({ id: `slope-a${a}-across-walk`, yaw: E, duration: 2.4, changes: [[0, move('walk', 0, 1)], [0.4, NONE]],
      what: 'on the ramp, walk D (south, across the slope) 0.4 s, then idle 2 s', allow: [`slope-${a}`],
      expect: `walks across at 1.5 m/s (facing across: slope modifier 1), then ${a < 46 ? 'stays' : 'EDGE'}`,
      legs: [[180, 1.5 * 0.4 + 0.2]], bounds: { z0: zMin + R } })
    mid.push({ id: `slope-a${a}-S-walk-down`, yaw: E, duration: 3, changes: [[0, move('walk', -1)], [2.0, NONE]],
      what: 'on the ramp, walk S (down, west) 2 s, then idle 1 s', allow: [`slope-${a}`],
      expect: `walks down at ~${r2(1.5 * slopeMod(-a))} m/s horizontal (x${r2(slopeMod(-a))}) to the foot, then 1.5 on the flat`,
      legs: [[W, 1.5 * 1.35 * 2 + 0.3]] })
    mid.push({ id: `slope-a${a}-jump-tap`, yaw: E, duration: 2.5, presses: [[0.3, 0.1]], changes: [],
      what: 'on the ramp, tap jump at 0.3 s, no movement keys', allow: [`slope-${a}`],
      expect: 'a 1 m standing jump straight up (ApplyJump), lands back on the ramp, then as the stand case', legs: [[W, 0.3]] })
  }
  subs.push({ sub: `a${a}-mid`, spawn: [fx, fy, zMid], lift, start: 'placed', scenarios: mid, allow: [`slope-${a}`],
    note: `On the ${a} deg ramp: feet at x ${fx}, ${lift} m above the ramp surface there (the capsule, r 0.38 incl. Unity's skin, touches the ramp 1.5 m up plus 0.05 m), facing east (up). stand4 uses settle 0 so a slide is recorded from the first grounded frame.` })

  // ---- down from the plateau ----
  const down = []
  for (const g of ['walk', 'jog', 'run']) {
    const t = r3(Math.min(tFor(g, TOP_X - CREST_X) + ramp / (V[g] * slopeMod(-a)) + (foot - DOWN_STOP) / V[g], WALK_CAP))
    down.push({ id: `slope-a${a}-down-${g}`, yaw: W, duration: t + 1.5, changes: [[0, move(g)], [t, NONE]],
      what: `${g} W from the plateau down the ${a} deg ramp, release at ${t.toFixed(2)} s (modelled x ${DOWN_STOP} on the track${t === WALK_CAP ? ', walk capped at 8 s' : ''}); 3.5 m run-up before the crest`,
      expect: downExpect(a, g), allow: [`slope-${a}`, 'plateau'], legs: [[W, V[g] * 1.35 * t + 0.5]] })
  }
  subs.push({ sub: `a${a}-top`, spawn: [TOP_X, 3, zMid], scenarios: down,
    note: `Plateau (x 148..152, 3 m), 0.5 m from its east edge, above the ${a} deg ramp, facing west.` })
}

const header = `Slopes suite: walk/jog/run up every ramp, placed on every ramp (stand 4 s; on ramps <= 46 deg also walk across,
walk down, jump), walk/jog/run down every ramp from the plateau. Ramps 10/20/30/40/45/46/47/50/60/70/80 deg.
Kata: 5974 "TASK: locomotion — скольжение по склонам как в Unity Explorer".

Geometry (layout.ts/course.ts at 04e0978): each ramp is a rotated box whose top face rises east from 0.2 m below the
ground to the plateau edge x 148, y 3; ground-level foot x = 148 - 3/tan(a): 10: 130.99, 20: 139.76, 30: 142.80,
40: 144.42, 45: 145.00, 46: 145.10, 47: 145.20, 50: 145.48, 60: 146.27, 70: 146.91, 80: 147.47. Lanes 2.4 m wide at
z 70 + 2.8i (gaps 0.4 m, too narrow for the capsule), plateau x 148..152, z 70..100.4, 3 m high, east face drops to
flat ground (x 152..160, scene edge at 160). West of each foot: flat ground and the open track, no colliders.
Up: release planned on Unity's slope-slowed speed to reach x 149, but never later than the flat-speed time to x 150.8
(Bevy has no slope modifier and climbs up to 67.5 deg), so the worst case stops before the plateau's east edge.
Lanes 47..60: W is held about 1 s against the ramp in Unity (blocked) before that cap; 70/80: 1 s after reaching the foot.

Unity behaviour ($UNITY_EXPLORER_DIR/Explorer/Assets/DCL/Character/CharacterMotion/...):
- Limit: CharacterObject/CharacterObject.prefab CharacterController m_SlopeLimit 46 (no climbing above it);
  Velocity/ApplyEdgeSlip.cs:52 flags IsOnASteepSlope when the ground normal under the capsule is steeper than 46.
- Slide: on a steep contact gravity points down the slope (ApplyEdgeSlip.cs:71); Velocity/ApplyGravity.cs:22-27 keeps
  the current gravity magnitude along it and :48-49 adds g*dt per tick, Systems/InterpolateCharacterSystem.cs moves
  by SlopeGravity: the slide accelerates at ~g along the ramp (not g*sin a). No input acceleration while steep
  (ApplyCharacterMovementVelocity.cs uses air acceleration when IsOnASteepSlope).
- Speed on a ramp: ApplyCharacterMovementVelocity.cs:19-22 SlopeVelocityModifier (asset: linear, 1.35 at -55 deg,
  1 at 0, 0.65 at +55, clamped) by the angle between the facing and the slope: uphill x(1 - 0.35 a/55), downhill
  x(1 + 0.35 a/55). Across the slope: x1.
- Down: ApplySlopeModifier.cs snaps the feet onto the ramp (ray 0.45 m walk/jog, 0.55 m run) unless steep or airborne.
- Bevy: MAX_CLIMBABLE_INCLINE 67.5 deg (1.5*PI/4, crates/common/src/dynamics.rs). Expected to differ on 47/50/60.
Bevy start (a*-mid sub-suites, placed on the ramp): by default /movement_trace starts only once still, grounded and
within 0.02 m of the spawn, and a sliding placement fails after 5 spawns. These sub-suites run with --start placed
(spawns.tsv column 3, "start":"placed" in the Bevy line): one placement, t = 0 on the first grounded frame settle s
after it (or 5 s later if never grounded), wherever the player is, as the Unity recorder starts (needs an engine build
with the option; the trace header then has extra.start "placed"). The traces 5974 asks for also want the ground normal or angle in "extra" in both recorders (not there yet).`

L.writeSuite('slopes', subs, header, 4000)
