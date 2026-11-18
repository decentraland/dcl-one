const LAB = decodeURIComponent(new URL('../', import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, ''); const REPO = LAB.replace(/\/tooling\/locomotion-lab$/, '');
// Shared code for the geometry-course suites at 20,40 (sdk7-test-scenes PR #132, branch feat/locomotion-test-scene,
// scenes/20,40-locomotion-track at 04e0978 "feat: geometry course beside the locomotion track").
// Each suite folder has gen.mjs (node <suite>/gen.mjs) that imports this file and writes, inside the suite folder:
//   <sub>/*.json    one sub-suite per spawn point (the recorders take one spawn per suite run)
//   spawns.tsv      sub<TAB>spawn[<TAB>start], read by ../run-unity.sh and ../run-bevy.sh; start (sub.start) is the
//                   Bevy recorder's --start: 'placed' where the spawn is on an edge or slope the player may slide off
//   README.txt      ids, spawns, expected Unity outcome, one command per sub-suite
// Scenario format 1 (trace-format.md). Coordinates are scene metres: x east, z north, (0,0) = SW corner of 20,40;
// world = scene + (320, 0, 640). Yaw: degrees clockwise from north (0 = +z, 90 = +x = east, -90 = west), the same in
// both recorders (Unity Quaternion.Euler(0, yaw, 0) * forward; Bevy yaw_direction()).
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const LOCO = LAB
export const GEO = `${LOCO}/scenarios-geo`
export const UNITY_OUT = `${LOCO}/traces/geo-unity`
export const BEVY_OUT = `${LOCO}/traces/geo-bevy`
export const { sim } = await import(pathToFileURL(`${LOCO}/double-jump/unity-dj-sim.mjs`).href)

export const r3 = (x) => Math.round(x * 1000) / 1000
export const r2 = (x) => Math.round(x * 100) / 100
export const fmt = (x) => String(r3(x))
const rad = (d) => (d * Math.PI) / 180

// ---------- geometry (layout.ts / course.ts) ----------
export const EDGE_X = 130 // COURSE_FRONT_X: west face of every ledge, first riser of every stair, x of the ledge edges
export const LEDGES = [0.5, 1, 2, 3, 4.7, 10].map((h, i) => ({ h, zMin: 2 + 6 * i, zMid: 4 + 6 * i })) // x 130..140, 4 m wide
export const STAIRS = [0.1, 0.2, 0.3, 0.35, 0.4, 0.5, 0.6].map((r, i) => ({ r, zMin: 40 + 4 * i, zMid: 41.5 + 4 * i, top: r3(6 * r) }))
// stairs: step s (0..5) spans x 130+0.5s .. +0.5 (top step s=5: 132.5..134.5), height (s+1)*riser; 3 m wide
export const STAIR_TOP_X1 = 134.5
export const SLOPES = [10, 20, 30, 40, 45, 46, 47, 50, 60, 70, 80].map((a, i) => ({
  a, zMin: r3(70 + 2.8 * i), zMid: r3(71.2 + 2.8 * i), foot: r3(148 - 3 / Math.tan(rad(a))),
}))
export const CREST_X = 148 // ramps rise east to the plateau x 148..152, y 3, z 70..100.4
export const PLATEAU = { x0: 148, x1: 152, z0: 70, z1: 100.4, y: 3 }
export const WALL = { x0: 150, x1: 150.5, z0: 103, z1: 127, h: 3 }
export const SCENE = { x0: 0, x1: 160, z0: 0, z1: 128 } // parcels 20..29 x 40..47; the open track is x < 128
export const slopeY = (s, x) => Math.max(0, 3 - (CREST_X - x) * Math.tan(rad(s.a)))

// footprints for the path check (a capsule entering one it does not allow is a geometry error)
export const FEATURES = [
  ...LEDGES.map((l) => ({ id: `ledge-${l.h}`, x0: 130, x1: 140, z0: l.zMin, z1: l.zMin + 4, top: () => l.h })),
  ...STAIRS.map((s) => ({ id: `stairs-${s.r}`, x0: 130, x1: STAIR_TOP_X1, z0: s.zMin, z1: s.zMin + 3,
    top: (x) => Math.min(6, Math.floor((x - 130) / 0.5) + 1) * s.r })),
  ...SLOPES.map((s) => ({ id: `slope-${s.a}`, x0: s.foot, x1: CREST_X, z0: s.zMin, z1: s.zMin + 2.4, top: (x) => slopeY(s, x) })),
  { id: 'plateau', x0: 148, x1: 152, z0: 70, z1: 100.4, top: () => 3 },
  { id: 'wall', x0: 150, x1: 150.5, z0: 103, z1: 127, top: () => 3 },
]
// Unity capsule: radius 0.3 + skin 0.08 (CharacterObject.prefab); Bevy 0.3 (common/src/dynamics.rs)
export const R = 0.38

// ---------- Unity defaults ($UNITY_EXPLORER_DIR, branch feat/locomotion-measurement) ----------
// CharacterMotion/Settings/CharacterControllerSettings.asset: WalkSpeed 1.5, JogSpeed 8, RunSpeed 10, Gravity -10,
// JogJumpHeight 1, RunJumpHeight 1.5, JumpGraceTime 0.15 (8 ticks of 0.02), JumpHeightStun 8, LongFallStunTime 0.75,
// NoSlipDistance 0.1, EdgeSlipSafeDistance 0.4, DownwardsSlopeJog/RunRaycastDistance 0.45/0.55, StepOffset 0.35,
// WallSlideDetectionDistance 0.5, WallSlideMaxMoveSpeedMultiplier 0, SlopeVelocityModifier linear 1.35 @-55 .. 0.65 @55.
// CharacterObject/CharacterObject.prefab CharacterController: height 1.6, radius 0.3, slopeLimit 46, skin 0.08.
export const V = { walk: 1.5, jog: 8, run: 10 }
export const JUMP_H = { stand: 1, walk: 1, jog: 1, run: 1.5 }
export const ACC = 21 // m/s^2 fitted to traces/unity-realdt (jog/run from rest: 0.95 m at 0.3 s, 8 m/s at 0.4 s)
export const slopeMod = (deg) => 1 - (0.35 * Math.max(-55, Math.min(55, deg))) / 55 // + uphill along the facing

/** Time (s) to cover d metres from rest on flat ground at gait g (constant acceleration, then v max). */
export function tFor(g, d) {
  const v = V[g], da = (v * v) / (2 * ACC)
  return d <= da ? Math.sqrt((2 * d) / ACC) : v / ACC + (d - da) / v
}
/** Distance (m) after t seconds from rest. */
export function dFor(g, t) {
  const v = V[g], ta = v / ACC
  return t <= ta ? 0.5 * ACC * t * t : 0.5 * v * ta + v * (t - ta)
}
/** Unity edge-slip class for a capsule centre `d` metres past an edge (ApplyEdgeSlip.cs + prefab radius 0.3). */
export function edgeClass(d) {
  if (d <= 0) return 'stays (centre over the ledge)'
  if (d <= 0.1) return 'stays (contact within NoSlipDistance 0.1 m of the centre)'
  const deg = (Math.asin(Math.min(1, d / 0.3)) * 180) / Math.PI
  if (d < 0.3 && deg <= 46) return `stays (edge contact normal ~${deg.toFixed(0)} deg <= slopeLimit 46: not steep, gravity stays vertical)`
  if (d < 0.3) return `slides off (edge contact normal ~${deg.toFixed(0)} deg > 46: IsOnASteepSlope, gravity turned along the contact tangent, accelerates ~g)`
  if (d < 0.38) return 'EDGE: capsule (r 0.3) no longer over the corner, skin 0.08 may still hold it; expect a fall'
  return 'falls (capsule clear of the corner)'
}

/**
 * Unity vertical outcome (unity-dj-sim.mjs tick model): presses [[t, hold]], gait g (first-jump height), optional ledge
 * of height h left at `leave` s. Returns { text, land, top, stun }: `top` is the height StunCharacterSystem keeps
 * (TopUngroundedHeight: y at the last vy >= 0 -> < 0 turn before landing, else the last grounded y), stun = top > 8.
 */
export function vertical(presses, g, { h = 0, leave = null, T = 8, doubleJump = true } = {}) {
  const { ev, rows } = sim(presses, JUMP_H[g], { ledge: leave == null ? null : { leave, h }, T, doubleJump })
  const out = ev.filter((e) => e.e !== 'press')
  const land = out.find((e) => e.e === 'land')?.t ?? null
  let top = leave == null ? 0 : h
  for (let i = 1; i < rows.length; i++) {
    if (land != null && rows[i].t > land) break
    if (rows[i - 1].vy >= 0 && rows[i].vy < 0) top = rows[i].y
  }
  const text = out.map((e) => `${e.e}@${e.t.toFixed(2)}${e.y != null ? `/y${e.y.toFixed(2)}` : ''}`).join(' ')
  return { text, land, top: r2(top), stun: top > 8, ev: out }
}

// ---------- scenarios ----------
const KEYS = { fwd: 0, right: 0, walk: false, sprint: false, jump: false }
export const NONE = { fwd: 0, right: 0, walk: false, sprint: false }
export const move = (g, fwd = 1, right = 0) => ({ fwd, right, walk: g === 'walk', sprint: g === 'run' })

/**
 * def: { id, what, expect, yaw, settle = 1.0, duration, changes: [[t, partial]], presses: [[t, hold]],
 *        legs: [[yawDeg, metres]] (worst-case horizontal path from the spawn), allow: [feature ids], bounds: {x0,x1,z0,z1} }
 */
export function scenario(def, seed) {
  const { id, yaw, settle = 1.0, changes = [], presses = [] } = def
  if (!/^[A-Za-z0-9._-]+$/.test(id)) throw new Error(`${id}: id must be letters, digits, . _ -`)
  const at = new Map()
  const put = (t, d) => at.set(r3(t), { ...(at.get(r3(t)) ?? {}), ...d })
  for (const [t, d] of changes) put(t, d)
  const ps = [...presses].sort((a, b) => a[0] - b[0])
  for (const [t, h] of ps) { if (h < 0.034) throw new Error(`${id}: press shorter than 2 frames`); put(t, { jump: true }); put(t + h, { jump: false }) }
  for (let i = 1; i < ps.length; i++) if (ps[i][0] < ps[i - 1][0] + ps[i - 1][1] + 0.034) throw new Error(`${id}: presses too close`)
  const times = [...at.keys()].sort((a, b) => a - b)
  if (times[0] !== 0) times.unshift(0)
  let state = { ...KEYS }
  const events = times.map((t) => { state = { ...state, ...(at.get(t) ?? {}) }; return { t, ...state } })
  const duration = Math.ceil(def.duration * 10) / 10
  if (!(duration > times.at(-1))) throw new Error(`${id}: duration ${duration} ends before the last event ${times.at(-1)}`)
  if (duration > 120) throw new Error(`${id}: duration over Bevy's 120 s`)
  const ev = events.map((e) => `    { "t": ${e.t}, "fwd": ${e.fwd}, "right": ${e.right}, "walk": ${e.walk}, "sprint": ${e.sprint}, "jump": ${e.jump} }`)
  const text = `{\n  "format": 1,\n  "id": "${id}",\n  "seed": ${seed},\n  "fps": 60,\n  "camera_yaw": ${yaw},\n  "settle": ${settle.toFixed(1)},\n  "duration": ${duration.toFixed(1)},\n  "events": [\n${ev.join(',\n')}\n  ]\n}\n`
  JSON.parse(text)
  return { ...def, settle, duration, text }
}

// ---------- geometry check ----------
const inside = (f, x, z, m) => x > f.x0 - m && x < f.x1 + m && z > f.z0 - m && z < f.z1 + m
/** Support height under (x, z) from the course (0 = ground). */
export function supportAt(x, z) {
  let y = 0, id = 'ground'
  for (const f of FEATURES) if (inside(f, x, z, 0)) { const t = f.top(x); if (t >= y) { y = t; id = f.id } }
  return { y, id }
}
/**
 * Throws on: spawn outside the scene, capsule at the spawn inside a feature it does not allow, spawn height off its
 * support (unless sub.edge or sub.lift), a path point outside the scene / the scenario bounds / inside a feature it
 * does not allow. Returns a one-line summary.
 */
export function checkSub(sub) {
  const [sx, sy, sz] = sub.spawn
  const errs = []
  const inScene = (x, z) => x >= SCENE.x0 + R && x <= SCENE.x1 - R && z >= SCENE.z0 + R && z <= SCENE.z1 - R
  if (!inScene(sx, sz)) errs.push(`spawn ${sub.spawn} outside the scene`)
  const sup = supportAt(sx, sz)
  if (!sub.edge) {
    const want = sup.y + (sub.lift ?? 0)
    if (Math.abs(sy - want) > 0.02) errs.push(`spawn y ${sy} but support ${sup.id} at ${r3(sup.y)} (+lift ${sub.lift ?? 0})`)
  }
  for (const f of FEATURES) if (!(sub.allow ?? []).includes(f.id) && f.id !== sup.id && inside(f, sx, sz, R)) errs.push(`capsule at the spawn touches ${f.id}`)
  let maxX = -1e9, minX = 1e9, maxZ = -1e9, minZ = 1e9
  for (const s of sub.scenarios) {
    let x = sx, z = sz
    const allow = new Set([...(sub.allow ?? []), ...(s.allow ?? []), sup.id])
    const b = { x0: -1e9, x1: 1e9, z0: -1e9, z1: 1e9, ...(s.bounds ?? {}) }
    const pts = [[x, z]]
    for (const [yaw, dist] of s.legs ?? []) {
      const n = Math.max(1, Math.ceil(dist / 0.05))
      for (let i = 1; i <= n; i++) pts.push([x + Math.sin(rad(yaw)) * (dist * i) / n, z + Math.cos(rad(yaw)) * (dist * i) / n])
      ;[x, z] = pts.at(-1)
    }
    for (const [px, pz] of pts) {
      maxX = Math.max(maxX, px); minX = Math.min(minX, px); maxZ = Math.max(maxZ, pz); minZ = Math.min(minZ, pz)
      if (!inScene(px, pz)) { errs.push(`${s.id}: path leaves the scene at ${r2(px)},${r2(pz)}`); break }
      if (px < b.x0 || px > b.x1 || pz < b.z0 || pz > b.z1) { errs.push(`${s.id}: path ${r2(px)},${r2(pz)} outside its bounds ${JSON.stringify(s.bounds)}`); break }
      const hit = FEATURES.find((f) => !allow.has(f.id) && inside(f, px, pz, R))
      if (hit) { errs.push(`${s.id}: path enters ${hit.id} at ${r2(px)},${r2(pz)}`); break }
    }
  }
  if (errs.length) throw new Error(`${sub.sub}: ${errs.join('; ')}`)
  return `support ${sup.id}${sub.edge ? ' (edge spawn: centre placed past the edge on purpose)' : ''}; worst-case paths stay in x ${r2(minX)}..${r2(maxX)}, z ${r2(minZ)}..${r2(maxZ)}`
}

// ---------- writing ----------
export const spawnStr = (s) => s.map(fmt).join(',')
export function unityCmd(suite, sub) {
  return `bash ${LOCO}/mcp.sh 8123 tools/call '{"name":"run_locomotion_suite","arguments":{"suite":"${GEO}/${suite}/${sub.sub}","repeats":2,"spawn":"${spawnStr(sub.spawn)}","input":"component","dt":"real","animations":false,"out":"${UNITY_OUT}/${suite}/${sub.sub}"}}'`
}
export function bevyCmd(suite, sub) {
  return `bash ${LOCO}/bevy-drive/dc.sh run 'suite.mjs {"scenarios":"${GEO}/${suite}/${sub.sub}","fps":[60],"repeats":2,"spawn":"${spawnStr(sub.spawn)}",${sub.start ? `"start":"${sub.start}",` : ''}"base":[20,40],"warmup":false,"out":"${BEVY_OUT}/${suite}/${sub.sub}"}'`
}

/** suite: folder name; subs: [{ sub, spawn: [x,y,z], note, allow, edge, lift, scenarios: [def] }]; header: README text. */
export function writeSuite(suite, subs, header, seed0) {
  const dir = path.join(GEO, suite)
  mkdirSync(dir, { recursive: true })
  for (const f of readdirSync(dir)) {
    const p = path.join(dir, f)
    if (statSync(p).isDirectory()) rmSync(p, { recursive: true })
  }
  let seed = seed0
  const ids = new Set()
  const blocks = []
  let runs = 0, secs = 0
  for (const sub of subs) {
    sub.scenarios = sub.scenarios.map((d) => scenario(d, ++seed))
    for (const s of sub.scenarios) { if (ids.has(s.id)) throw new Error(`duplicate id ${s.id}`); ids.add(s.id) }
    const check = checkSub(sub)
    const sd = path.join(dir, sub.sub)
    mkdirSync(sd, { recursive: true })
    for (const s of sub.scenarios) writeFileSync(path.join(sd, `${s.id}.json`), s.text)
    runs += sub.scenarios.length
    secs += sub.scenarios.reduce((a, s) => a + s.duration + s.settle + 1.5, 0)
    const w = Math.max(...sub.scenarios.map((s) => s.id.length), 24)
    const rows = sub.scenarios.map((s) => `  ${s.id.padEnd(w)} ${s.duration.toFixed(1).padStart(5)} s  settle ${s.settle.toFixed(1)}  yaw ${String(s.yaw).padStart(4)}  ${s.what}\n  ${''.padEnd(w)} Unity: ${s.expect}`)
    blocks.push(`--- ${sub.sub}: spawn ${spawnStr(sub.spawn)} (yaw from each scenario's camera_yaw), ${sub.scenarios.length} scenarios${sub.note ? `\n${sub.note}` : ''}
Geometry check: ${check}
Unity: ${unityCmd(suite, sub)}
Bevy:  ${bevyCmd(suite, sub)}
${rows.join('\n')}
`)
  }
  writeFileSync(path.join(dir, 'spawns.tsv'), `# sub\tspawn (scene x,y,z; yaw = scenario camera_yaw)\tstart (Bevy /movement_trace --start; empty = still)\n${subs.map((s) => `${s.sub}\t${spawnStr(s.spawn)}${s.start ? `\t${s.start}` : ''}`).join('\n')}\n`)
  const total = `${suite}: ${subs.length} sub-suites (one per spawn), ${runs} scenarios per repeat, ~${Math.round(secs / 6) / 10} min per repeat in Unity (scenario + settle + ~1.5 s spawn each).`
  writeFileSync(path.join(dir, 'README.txt'), `${total}\nGenerated by ${suite}/gen.mjs (node ${GEO}/${suite}/gen.mjs); edit the generator, not the JSON.\n\n${header.trim()}\n\n${COMMON}\n\n${blocks.join('\n')}`)
  console.log(total)
  return { subs: subs.length, runs }
}

const COMMON = `How to run (nothing here was run; prepared 2026-11-17):
Unity (standalone from the draft recorder PR, launched by the user, already running with --mcp on port 8123):
  Decentraland.exe --debug --mcp --dclenv zone --realm sdk7testscenes.dcl.eth --position 20,40
  The suite spawn is in coordinates of the scene the player stands in when the suite starts, so the player must stand
  in scene 20,40 (base 20,40) before each sub-suite; every scenario here ends inside it. If the player is elsewhere,
  move with MCP move_to (world = scene + 320,640; e.g. track centre 64,0,64 -> {"x":384,"y":0,"z":704}) or
  /goto-local via send_chat. Never the MCP teleport tool.
  One sub-suite: the "Unity:" line below, then poll until state completed:
    bash ${LOCO}/mcp.sh 8123 tools/call '{"name":"get_locomotion_status","arguments":{"waitSec":25}}'
  Whole suite in order (one run_locomotion_suite per spawn, waits for each): bash ${GEO}/run-unity.sh <suite> [sub-regex]
Bevy (web, current tree's movement scene only, never the old or the empty one):
  servers as in stages/README.txt §1 (vite :5173 and bevy-drive/serve-local-scene.sh start -> VERIFY OK), then one
  long-lived headed browser at the track:
    node ${LOCO}/bevy-drive/session.mjs --headed --guest-first --url 'http://localhost:5173/?baseDomain=decentraland.zone&realm=sdk7testscenes.dcl.eth&position=20,40&portables=http%3A%2F%2Flocalhost%3A8010'
  then each "Bevy:" line (suite.mjs inside the session: /movement_trace play --spawn x,y,z [--start placed], base
  check 20,40), or
  bash ${GEO}/run-bevy.sh <suite> [sub-regex]. Use "warmup":true for the first sub-suite of a session.
Traces: ${UNITY_OUT}/<suite>/<sub>/ and ${BEVY_OUT}/<suite>/<sub>/.
Scenario times are seconds from t = 0 (after the settle). Release and press times come from a flat-ground gait model
fitted to Unity (a ~21 m/s^2 to 1.5/8/10 m/s; Bevy's scene uses the same speeds and 20..25 m/s^2); the walk-off /
walkoff scenario of each spawn measures the real leave time. Vertical expectations come from
double-jump/unity-dj-sim.mjs (Unity tick model) with the modelled leave time.`
