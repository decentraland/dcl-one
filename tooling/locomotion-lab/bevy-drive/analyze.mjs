// Key numbers from trace files: node analyze.mjs <dir> [<dir>...]
// Per trace: fps measured, dropped, input mismatches, scene-tick share, first-move latency, distance
// while keys are held (to the last release), stop time/distance after the release, peak speed.
// Stop time, stop distance and peak speed use each frame's recorded `vel` (horizontal magnitude): `pos` may be
// rounded (Unity: 1 mm), so position differences over a 7 ms frame read as up to ~0.14 m/s of fake speed.
// Traces whose frames carry no `vel` fall back to position differences (speedSource says which).
// Distances while held and in total stay position-based. Jump metrics still use position differences.
// Then per scenario x fps: mean and spread (max - min) over repeats.
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import path from 'node:path'
import { animSummary } from '../anim-metrics/anim.mjs'

const MOVING = 0.05 // m/s: slower counts as stopped; stopT ends at the last frame above it (all later frames below)

export function analyze(text) {
  const lines = text.trim().split('\n').map((l) => JSON.parse(l))
  const header = lines[0]
  const footer = lines.at(-1)
  const frames = lines.filter((l) => l.type === 'frame')
  const h = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2])
  const p0 = header.extra?.start_pos ?? frames[0].pos
  // release: the first frame from which no movement input is held to the end
  let release = frames.length
  for (let i = frames.length - 1; i >= 0; i--) {
    if (frames[i].in.fwd || frames[i].in.right) break
    release = i
  }
  const speed = frames.map((f, i) => (i === 0 || f.dt <= 0 ? 0 : h(f.pos, frames[i - 1].pos) / f.dt))
  const hasVel = frames.every((f) => Array.isArray(f.vel))
  const vspeed = hasVel ? frames.map((f) => Math.hypot(f.vel[0], f.vel[2])) : speed
  const firstMove = frames.findIndex((f) => h(f.pos, p0) > 1e-4)
  let lastMoving = -1
  for (let i = frames.length - 1; i > 0; i--) if (vspeed[i] > MOVING) { lastMoving = i; break }
  const rel = frames[Math.min(release, frames.length - 1)]
  const relPrev = frames[Math.max(release - 1, 0)]
  const tEnd = frames.at(-1).t
  return {
    scenario: header.scenario, fps: header.fps_target, repeat: header.extra?.repeat, dt: header.extra?.dt_mode,
    seam: header.extra?.input_seam, animations: header.animations,
    frames: frames.length, fpsMeasured: +((frames.length - 1) / tEnd).toFixed(1),
    dropped: footer.dropped, mismatch: footer.extra?.input_mismatch_frames,
    sceneTickShare: +(footer.extra?.scene_tick_frames / frames.length).toFixed(3),
    // first frame whose position left the start (frame 0 moves when the scene answers in time)
    firstMoveT: firstMove >= 0 ? +frames[firstMove].t.toFixed(4) : null,
    releaseT: release < frames.length ? +rel.t.toFixed(4) : null,
    // position at the release frame's start = after the last held frame
    heldDist: +h(relPrev.pos, p0).toFixed(4),
    stopT: release < frames.length && lastMoving >= release ? +(frames[lastMoving].t - rel.t).toFixed(4) : 0,
    // vel integrated over the frames from the release (each frame's vel moves it over its dt)
    stopDist: release < frames.length
      ? +(hasVel ? frames.slice(release).reduce((a, f, k) => a + vspeed[release + k] * f.dt, 0)
        : h(frames.at(-1).pos, relPrev.pos)).toFixed(4)
      : null,
    stopDistPos: release < frames.length ? +h(frames.at(-1).pos, relPrev.pos).toFixed(4) : null,
    totalDist: +h(frames.at(-1).pos, p0).toFixed(4),
    peakSpeed: +Math.max(...vspeed).toFixed(3),
    speedSource: hasVel ? 'vel' : 'pos',
    finalPos: frames.at(-1).pos.map((v) => +v.toFixed(3)),
    minZ: Math.min(...frames.map((f) => f.pos[2])), maxZ: Math.max(...frames.map((f) => f.pos[2])),
    ...(frames.some((f) => f.in.jump) ? jumpMetrics(frames, speed) : {}),
    // animation metrics (anim-metrics/anim.mjs, Kata xm8n) only for traces whose frames carry extra.anim
    ...(frames.some((f) => Array.isArray(f.extra?.anim)) ? { anim: animSummary(frames) } : {}),
  }
}

// --- jumps (traces where some frame has in.jump true; others get none of these keys) ---
// A press is a frame where in.jump turns true. Its takeoff is the first frame from the press that is not
// grounded; its landing the next grounded frame. Ground y = y of the last grounded frame before takeoff.
// - takeoffT, takeoffLatency (takeoffT - pressT); null when the press never left the ground
// - airtime = landT - takeoffT; apex = max y in the air - ground y; apexT from takeoff
// - airDist: horizontal, from the last grounded position to the landing frame's position
// - takeoffSpeed: horizontal speed of the frame before takeoff (grounded) and of the takeoff frame;
//   landSpeed: of the last airborne frame and of the landing frame
// - keysAtLanding: movement keys held on the landing frame; when none, stopT/stopDist: from landing to the
//   last frame faster than MOVING (and its distance from the landing position), up to the next press or the end
// airSegments counts every airborne stretch; unpressed counts those no press accounts for (a held key
// re-jumping on landing, a ledge).
export function jumpMetrics(frames, speed) {
  const r3 = (x) => (x == null ? null : +x.toFixed(4))
  const h = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2])
  const presses = []
  frames.forEach((f, i) => { if (f.in.jump && !(i > 0 && frames[i - 1].in.jump)) presses.push(i) })
  const segments = []
  for (let i = 1; i < frames.length; i++) {
    if (!frames[i].grounded && frames[i - 1].grounded) {
      let land = i
      while (land < frames.length && !frames[land].grounded) land++
      segments.push({ off: i, land: land < frames.length ? land : null })
    }
  }
  const used = new Set()
  const jumps = presses.map((p, k) => {
    const next = presses[k + 1] ?? frames.length
    const s = segments.find((s) => s.off >= p && s.off < next && !used.has(s))
    const pressT = frames[p].t
    // the rule is one press per airtime: a press while airborne (the frame before it not grounded) breaks it
    const airbornePress = p > 0 && !frames[p - 1].grounded
    if (!s) return { pressT: r3(pressT), airbornePress, takeoffT: null }
    used.add(s)
    const { off, land } = s
    const groundY = frames[off - 1].pos[1]
    const airEnd = land ?? frames.length
    let apexI = off
    for (let i = off; i < airEnd; i++) if (frames[i].pos[1] > frames[apexI].pos[1]) apexI = i
    const j = {
      pressT: r3(pressT), airbornePress, takeoffT: r3(frames[off].t), takeoffLatency: r3(frames[off].t - pressT),
      landT: land != null ? r3(frames[land].t) : null,
      airtime: land != null ? r3(frames[land].t - frames[off].t) : null,
      apex: r3(frames[apexI].pos[1] - groundY), apexT: r3(frames[apexI].t - frames[off].t),
      airDist: r3(h(frames[land ?? frames.length - 1].pos, frames[off - 1].pos)),
      takeoffSpeed: r3(speed[off - 1]), takeoffFrameSpeed: r3(speed[off]),
      landSpeed: land != null ? r3(speed[land - 1]) : null, landFrameSpeed: land != null ? r3(speed[land]) : null,
      keysAtLanding: land != null ? !!(frames[land].in.fwd || frames[land].in.right) : null,
      stopT: null, stopDist: null,
    }
    if (land != null && !j.keysAtLanding) {
      let end = Math.min(next, frames.length) - 1
      // only while no movement key is held from the landing on
      for (let i = land; i <= end; i++) if (frames[i].in.fwd || frames[i].in.right) { end = i - 1; break }
      let last = land
      for (let i = end; i >= land; i--) if (speed[i] > MOVING) { last = i; break }
      j.stopT = r3(speed[last] > MOVING ? frames[last].t - frames[land].t : 0)
      j.stopDist = r3(h(frames[end].pos, frames[land].pos))
    }
    return j
  })
  return {
    airSegments: segments.length, unpressed: segments.length - used.size,
    airbornePresses: jumps.filter((j) => j.airbornePress).length, jumps,
  }
}

const JUMP_KEYS = ['takeoffLatency', 'airtime', 'apex', 'apexT', 'airDist', 'takeoffSpeed', 'takeoffFrameSpeed',
  'landSpeed', 'landFrameSpeed', 'stopT', 'stopDist']

export function table(dirs) {
  const rows = []
  for (const dir of dirs) {
    if (!existsSync(dir)) continue
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort()) {
      rows.push({ dir: path.basename(dir), file: f, ...analyze(readFileSync(path.join(dir, f), 'utf8')) })
    }
  }
  const groups = new Map()
  for (const r of rows) {
    const k = `${r.dir} ${r.scenario} fps${r.fps}`
    groups.set(k, [...(groups.get(k) ?? []), r])
  }
  const stat = (xs) => {
    const v = xs.filter((x) => typeof x === 'number')
    if (!v.length) return null
    const mean = v.reduce((a, b) => a + b, 0) / v.length
    return { mean: +mean.toFixed(4), spread: +(Math.max(...v) - Math.min(...v)).toFixed(4) }
  }
  const summary = [...groups].map(([k, rs]) => ({
    group: k, n: rs.length,
    heldDist: stat(rs.map((r) => r.heldDist)), stopT: stat(rs.map((r) => r.stopT)),
    stopDist: stat(rs.map((r) => r.stopDist)), stopDistPos: stat(rs.map((r) => r.stopDistPos)), totalDist: stat(rs.map((r) => r.totalDist)),
    firstMoveT: stat(rs.map((r) => r.firstMoveT)), peakSpeed: stat(rs.map((r) => r.peakSpeed)),
    fpsMeasured: stat(rs.map((r) => r.fpsMeasured)), dropped: rs.map((r) => r.dropped),
    mismatch: rs.map((r) => r.mismatch), sceneTickShare: stat(rs.map((r) => r.sceneTickShare)),
  }))
  // per scenario x fps and jump number: mean and spread over repeats (traces with jumps only)
  const jumpSummary = [...groups].filter(([, rs]) => rs.some((r) => r.jumps)).map(([k, rs]) => {
    const n = Math.max(...rs.map((r) => r.jumps?.length ?? 0))
    return {
      group: k, n: rs.length, airSegments: rs.map((r) => r.airSegments), unpressed: rs.map((r) => r.unpressed),
      airbornePresses: rs.map((r) => r.airbornePresses),
      jumps: Array.from({ length: n }, (_, j) => ({
        jump: j + 1,
        tookOff: rs.map((r) => r.jumps?.[j]?.takeoffT != null),
        ...Object.fromEntries(JUMP_KEYS.map((key) => [key, stat(rs.map((r) => r.jumps?.[j]?.[key]))])),
      })),
    }
  })
  return { rows, summary, jumpSummary }
}

if (process.argv[1]?.endsWith('analyze.mjs')) {
  const { rows, summary, jumpSummary } = table(process.argv.slice(2))
  for (const r of rows) console.log(JSON.stringify(r))
  console.log('--- summary')
  for (const s of summary) console.log(JSON.stringify(s))
  if (jumpSummary.length) {
    console.log('--- jump summary')
    for (const s of jumpSummary) console.log(JSON.stringify(s))
  }
}
