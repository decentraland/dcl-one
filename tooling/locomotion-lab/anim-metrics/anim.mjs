// Animation metrics on locomotion traces (Kata xm8n, T1). Field layout: Kata 3v6k (T0) + the xm8n comment.
//   node anim-metrics/anim.mjs <dir|file>...              per trace: one JSON line
//   node anim-metrics/anim.mjs --ref <dir> --cmp <dir>    pairs by file name (<scenario>__fps<N>__r<k>.jsonl):
//                                                          both summaries + max |Δb| per input segment, t90 pairs
// Frame fields read (all optional; a metric whose field is missing is null):
//   extra.anim = [{clip, w, t, speed}]  clip name (any path/extension/case; trailing digits dropped: DoubleJump_Base2
//                                      = Double_Jump_Base), w weight (renormalised here), t phase = time / clip
//                                      length (fractional part used), speed playback rate (negative = backwards)
//   extra.locomotion (Bevy, LOCO line) or extra.jump_count / extra.glide / extra.anim_params.IsStunned (Unity)
//   in, pos, vel, grounded, dt, t, extra.scene_tick: as in trace-format.md
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'

export const LOCO = { idle: 0, walk: 1, jog: 2, run: 3 } // Unity MovementBlend positions
const MOVING_CLIPS = new Set(['walk', 'jog', 'run'])
const W_MIN = 0.01 // weights below this do not count for reverse playback / dominance changes
const r4 = (x) => (x == null || !Number.isFinite(x) ? null : +x.toFixed(4))
const median = (xs) => {
  const v = xs.filter((x) => x != null && Number.isFinite(x)).sort((a, b) => a - b)
  if (!v.length) return null
  const m = v.length >> 1
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2
}
const frac = (x) => x - Math.floor(x)
const wrap = (d) => d - Math.round(d) // phase difference in (-0.5, 0.5]

// ---------------------------------------------------------------- clips
export function clipKey(name) {
  const base = String(name).replace(/\\/g, '/').split('/').pop().replace(/\.(glb|gltf|anim|fbx)$/i, '')
  return base.toLowerCase().replace(/[^a-z0-9]/g, '').replace(/\d+$/, '')
}

export function phaseOf(key) {
  if (key in LOCO) return key
  if (key.includes('doublejump')) return 'double_jump'
  if (key.includes('hardlanding')) return 'hard_landing'
  if (key.includes('glid')) return key.includes('start') ? 'glide_start' : key.includes('end') ? 'glide_end' : 'glide'
  if (key.includes('longfall')) return 'long_fall'
  for (const p of ['start', 'rise', 'mid', 'fall', 'end']) if (key.includes('jump' + p)) return 'jump_' + p
  if (key.includes('jogstop')) return 'jog_stop'
  if (key.includes('slide')) return 'slide'
  return 'other'
}

// a frame's clips, weights renormalised to sum 1, zero weights dropped; null without extra.anim
export function anims(frame) {
  const a = frame.extra?.anim
  if (!Array.isArray(a)) return null
  const live = a.filter((c) => c && c.w > 0)
  const sum = live.reduce((s, c) => s + c.w, 0)
  return live.map((c) => ({
    clip: c.clip, key: clipKey(c.clip), w: sum > 0 ? c.w / sum : 0,
    t: typeof c.t === 'number' ? frac(c.t) : null, speed: typeof c.speed === 'number' ? c.speed : null,
  }))
}

// effective blend b = Σ w_i idx_i over Idle/Walk/Jog/Run, normalised over those four; null when none plays
export function blend(frame) {
  const a = anims(frame)
  if (!a) return null
  let ws = 0, s = 0
  for (const c of a) if (c.key in LOCO) { ws += c.w; s += c.w * LOCO[c.key] }
  return ws > 1e-6 ? s / ws : null
}

export function dominant(frame) {
  const a = anims(frame)
  if (!a?.length) return null
  return a.reduce((m, c) => (c.w > m.w ? c : m))
}

// ---------------------------------------------------------------- per-frame series
export function speedH(frames) {
  return frames.map((f, i) => Array.isArray(f.vel) ? Math.hypot(f.vel[0], f.vel[2])
    : i > 0 && f.dt > 0 ? Math.hypot(f.pos[0] - frames[i - 1].pos[0], f.pos[2] - frames[i - 1].pos[2]) / f.dt : 0)
}

// cadence (cycles/s) = weighted phase advance of Walk/Jog/Run clips present in this and the previous frame;
// null when they hold < half the weight (idle, air) or the frame has no clips
export function cadenceSeries(frames) {
  return frames.map((f, i) => {
    if (i === 0 || !(f.dt > 0)) return null
    const a = anims(f), p = anims(frames[i - 1])
    if (!a || !p) return null
    let w = 0, d = 0
    for (const c of a) {
      if (!MOVING_CLIPS.has(c.key) || c.t == null) continue
      const prev = p.find((q) => q.key === c.key && q.t != null)
      if (!prev) continue
      w += c.w; d += c.w * wrap(c.t - prev.t)
    }
    return w >= 0.5 ? d / w / f.dt : null
  })
}

// reverse playback: speed < 0 on a clip with w >= W_MIN; phaseBack: a looping locomotion clip's phase went down
export function reverseStats(frames) {
  const bySpeed = [], byPhase = [], clips = new Set()
  frames.forEach((f, i) => {
    const a = anims(f)
    if (!a) return
    const neg = a.filter((c) => c.w >= W_MIN && c.speed != null && c.speed < 0)
    if (neg.length) { bySpeed.push(i); neg.forEach((c) => clips.add(c.clip)) }
    const p = i > 0 ? anims(frames[i - 1]) : null
    if (p && a.some((c) => c.w >= W_MIN && c.key in LOCO && c.t != null &&
      p.some((q) => q.key === c.key && q.t != null && wrap(c.t - q.t) < -1e-6))) byPhase.push(i)
  })
  const time = (idx) => r4(idx.reduce((s, i) => s + (frames[i].dt || 0), 0))
  return {
    reverseFrames: bySpeed.length, reverseTime: time(bySpeed), reverseFirstT: bySpeed.length ? r4(frames[bySpeed[0]].t) : null,
    reverseClips: [...clips], phaseBackFrames: byPhase.length, phaseBackTime: time(byPhase),
  }
}

// dominant clip timeline: [{t, clip}] at every change (first frame included)
export function timeline(frames) {
  const out = []
  for (const f of frames) {
    const d = dominant(f)
    const clip = d ? d.clip : null
    if (!out.length || out.at(-1).clip !== clip) out.push({ t: r4(f.t), clip })
  }
  return out
}

// weight-time (∫ w dt) of each clip outside Idle/Walk/Jog/Run, and the largest per-frame non-locomotion weight
export function nonLoco(frames) {
  const byClip = {}
  let max = 0, time = 0
  for (const f of frames) {
    const a = anims(f)
    if (!a) continue
    let w = 0
    for (const c of a) if (!(c.key in LOCO)) { w += c.w; byClip[c.clip] = (byClip[c.clip] ?? 0) + c.w * (f.dt || 0) }
    max = Math.max(max, w)
    if (w > W_MIN) time += f.dt || 0
  }
  return { nonLocoMax: r4(max), nonLocoTime: r4(time), nonLocoWeightTime: Object.fromEntries(Object.entries(byClip).map(([k, v]) => [k, r4(v)])) }
}

// ---------------------------------------------------------------- input segments, steady state, t90
const inKey = (f) => [f.in.fwd, f.in.right].map((x) => Math.round(x * 1000)).join(',') + (f.in.walk ? ' walk' : '') + (f.in.sprint ? ' sprint' : '')
const inLabel = (f) => (!f.in.fwd && !f.in.right ? 'none' : `${f.in.walk ? 'walk' : f.in.sprint ? 'run' : 'jog'} ${+f.in.fwd.toFixed(3)},${+f.in.right.toFixed(3)}`)

// segments of constant movement input (jump ignored): [{i0, i1 (exclusive), from, to, in}]
export function segments(frames) {
  const out = []
  frames.forEach((f, i) => {
    if (i === 0 || inKey(f) !== inKey(frames[i - 1])) out.push({ i0: i, i1: frames.length, from: f.t, in: inLabel(f) })
    if (out.length > 1) out.at(-2).i1 = out.at(-1).i0
  })
  out.forEach((s) => { s.to = s.i1 < frames.length ? frames[s.i1].t : frames.at(-1).t + (frames.at(-1).dt || 0) })
  return out
}

// steady state per segment >= minHold: medians over the last `tail` s of b, cadence, horizontal speed; stride = v / cadence
export function steady(frames, { minHold = 1.0, tail = 0.3 } = {}) {
  const b = frames.map(blend), cad = cadenceSeries(frames), v = speedH(frames)
  return segments(frames).filter((s) => s.to - s.from >= minHold).map((s) => {
    const idx = []
    for (let i = s.i0; i < s.i1; i++) if (frames[i].t >= s.to - tail) idx.push(i)
    const c = median(idx.map((i) => cad[i])), sp = median(idx.map((i) => v[i]))
    return {
      from: r4(s.from), to: r4(s.to), in: s.in, b: r4(median(idx.map((i) => b[i]))), cadence: r4(c), speed: r4(sp),
      stride: c != null && Math.abs(c) > 0.05 && sp != null ? r4(sp / Math.abs(c)) : null,
    }
  })
}

// t90 of b after each input change: time to cover 90 % of the way from b0 (b before the change; 0 for the first
// segment when it starts moving, since the settle before t = 0 is idle) to the target (mean b over the segment's
// last min(0.25 s, 1/3 of it)); `settled` = b moved < 0.05 over that tail. null t90: never reached or |Δ| < minStep.
export function t90s(frames, { minStep = 0.1 } = {}) {
  const b = frames.map(blend)
  return segments(frames).map((s, k) => {
    const b0 = k === 0 ? (s.in === 'none' ? null : 0) : b[s.i0 - 1]
    const tailLen = Math.min(0.25, (s.to - s.from) / 3)
    const tail = []
    for (let i = s.i0; i < s.i1; i++) if (frames[i].t >= s.to - tailLen - 1e-9 && b[i] != null) tail.push(b[i])
    const target = tail.length ? tail.reduce((a, x) => a + x, 0) / tail.length : null
    const row = { t: r4(s.from), in: s.in, b0: r4(b0), target: r4(target), settled: tail.length ? Math.max(...tail) - Math.min(...tail) < 0.05 : false, t90: null }
    if (b0 == null || target == null || Math.abs(target - b0) < minStep) return row
    for (let i = s.i0; i < s.i1; i++) {
      if (b[i] != null && (b[i] - b0) / (target - b0) >= 0.9) { row.t90 = r4(frames[i].t - s.from); break }
    }
    return row
  })
}

// ---------------------------------------------------------------- client vs client
// b of `frames` at time t: linear between the two frames around t, null if either has no b or t is outside
function bAt(frames, bs, t) {
  if (t < frames[0].t || t > frames.at(-1).t) return null
  let lo = 0, hi = frames.length - 1
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (frames[m].t <= t) lo = m; else hi = m }
  if (bs[lo] == null || bs[hi] == null) return null
  const span = frames[hi].t - frames[lo].t
  return span > 0 ? bs[lo] + (bs[hi] - bs[lo]) * (t - frames[lo].t) / span : bs[lo]
}

// max |b_ref - b_cmp| over [from, to] at the reference's frame times (cmp interpolated)
export function compareBlend(ref, cmp, { from = -Infinity, to = Infinity } = {}) {
  const br = ref.map(blend), bc = cmp.map(blend)
  let n = 0, skipped = 0, max = 0, at = null, sum = 0
  ref.forEach((f, i) => {
    if (f.t < from || f.t > to) return
    const y = bAt(cmp, bc, f.t)
    if (br[i] == null || y == null) { skipped++; return }
    const d = Math.abs(br[i] - y)
    n++; sum += d
    if (d > max) { max = d; at = f.t }
  })
  return { n, skipped, maxAbsDb: n ? r4(max) : null, atT: r4(at), meanAbsDb: n ? r4(sum / n) : null }
}

// ---------------------------------------------------------------- model state (LOCO / Unity extra)
export function modelState(f) {
  const e = f.extra ?? {}
  if (e.locomotion) {
    const l = e.locomotion
    return { src: 'loco', gait: l.gait, grounded: l.grounded, jumpCount: l.jump_count, glide: l.glide, stunned: l.stunned, sliding: l.sliding }
  }
  if ('jump_count' in e || e.anim_params) {
    const p = e.anim_params ?? {}
    return {
      src: 'unity', gait: e.kind ?? null, grounded: p.IsGrounded ?? f.grounded ?? null, jumpCount: p.JumpCount ?? e.jump_count ?? null,
      glide: e.glide ?? null, stunned: p.IsStunned ?? e.stunned ?? null, sliding: p.SlideBlend != null ? p.SlideBlend > 0.5 : null,
    }
  }
  return null
}

// changes of jumpCount / glide / stunned: [{t, field, from, to}]. LOCO arrives one scene reply after the state it
// describes (Kata xhe3, live check): with locoShift a change is dated at the previous frame with scene_tick 1.
export function modelEvents(frames, { locoShift = true } = {}) {
  const out = []
  let prev = null
  frames.forEach((f, i) => {
    const s = modelState(f)
    if (!s) return
    if (prev) {
      for (const field of ['jumpCount', 'glide', 'stunned']) {
        if (s[field] === prev[field] || s[field] == null) continue
        let j = i
        if (locoShift && s.src === 'loco') for (let k = i - 1; k >= 0; k--) if (frames[k].extra?.scene_tick === 1) { j = k; break }
        out.push({ t: r4(frames[j].t), field, from: prev[field], to: s[field], ...(j !== i ? { tRaw: r4(f.t) } : {}) })
      }
    }
    prev = s
  })
  return out
}

export function stunSegments(frames, events = modelEvents(frames)) {
  const out = []
  for (const e of events.filter((e) => e.field === 'stunned')) {
    if (e.to === true) out.push({ t: e.t, dur: null })
    else if (out.length && out.at(-1).dur == null) out.at(-1).dur = r4(e.t - out.at(-1).t)
  }
  return out
}

// ---------------------------------------------------------------- jumps
// per press (in.jump rising edge), times relative to the press: takeoff, apex, landing (grounded / pos.y, as
// analyze.mjs); collapsed dominant-clip and phase sequences; the first time of each phase; clip at apex and at
// landing; model events. Window: up to the next press, landing + `after` s, or the end.
export function jumpPhases(frames, { after = 0.7, events = modelEvents(frames) } = {}) {
  const presses = []
  frames.forEach((f, i) => { if (f.in.jump && !(i > 0 && frames[i - 1].in.jump)) presses.push(i) })
  return presses.map((p, k) => {
    const t0 = frames[p].t, next = presses[k + 1] ?? frames.length
    let off = -1
    for (let i = Math.max(p, 1); i < next; i++) if (!frames[i].grounded) { off = i; break }
    let land = -1, apex = -1
    if (off >= 0) {
      for (let i = off; i < frames.length && !frames[i].grounded; i++) { if (apex < 0 || frames[i].pos[1] > frames[apex].pos[1]) apex = i; land = i + 1 }
      if (land >= frames.length) land = -1
    }
    let end = next
    if (land >= 0) while (end > land && frames[end - 1].t > frames[land].t + after) end--
    const rel = (i) => (i >= 0 ? r4(frames[i].t - t0) : null)
    const seq = [], phases = [], firstAt = {}
    for (let i = p; i < end; i++) {
      const d = dominant(frames[i])
      const clip = d?.clip ?? null, phase = d ? phaseOf(d.key) : null
      const t = r4(frames[i].t - t0)
      if (!seq.length || seq.at(-1).clip !== clip) seq.push({ t, clip, phase })
      if (!phases.length || phases.at(-1).phase !== phase) phases.push({ t, phase })
      if (phase && !(phase in firstAt)) firstAt[phase] = t
    }
    const tEnd = end < frames.length ? frames[end].t : Infinity
    const hasAnim = frames.slice(p, end).some((f) => Array.isArray(f.extra?.anim))
    return {
      pressT: r4(t0), takeoffT: rel(off), apexT: rel(apex), landT: rel(land),
      apexH: apex >= 0 && off > 0 ? r4(frames[apex].pos[1] - frames[off - 1].pos[1]) : null,
      ...(hasAnim ? {
        apexClip: apex >= 0 ? dominant(frames[apex])?.clip ?? null : null, landClip: land >= 0 ? dominant(frames[land])?.clip ?? null : null,
        seq, phases, firstAt,
      } : {}),
      model: events.filter((e) => e.t >= t0 && e.t < tEnd).map((e) => ({ ...e, t: r4(e.t - t0) })),
    }
  })
}

// ---------------------------------------------------------------- per trace
export function parseTrace(text) {
  const lines = text.trim().split('\n').map((l) => JSON.parse(l))
  return { header: lines[0], frames: lines.filter((l) => l.type === 'frame') }
}

export function animSummary(frames) {
  const hasAnim = frames.some((f) => Array.isArray(f.extra?.anim))
  const events = modelEvents(frames)
  // Unity cross-check: b from the clip weights against the Animator's own MovementBlend
  const mbDiff = frames.map((f) => (f.extra?.anim_params?.MovementBlend != null && blend(f) != null ? Math.abs(blend(f) - f.extra.anim_params.MovementBlend) : null)).filter((x) => x != null)
  const sums = frames.map((f) => (Array.isArray(f.extra?.anim) ? f.extra.anim.reduce((s, c) => s + (c?.w ?? 0), 0) : null)).filter((x) => x != null)
  return {
    hasAnim, model: frames.some((f) => modelState(f)) ? modelState(frames.find((f) => modelState(f))).src : null,
    ...(hasAnim ? {
      weightSumRange: sums.length ? [r4(Math.min(...sums)), r4(Math.max(...sums))] : null,
      ...(mbDiff.length ? { maxAbsBMinusMovementBlend: r4(Math.max(...mbDiff)) } : {}),
      switches: Math.max(0, timeline(frames).length - 1), timeline: timeline(frames),
      ...nonLoco(frames), ...reverseStats(frames), steady: steady(frames), t90: t90s(frames),
    } : {}),
    stuns: stunSegments(frames, events),
    ...(frames.some((f) => f.in.jump) ? { jumps: jumpPhases(frames, { events }) } : {}),
  }
}

function files(args) {
  return args.flatMap((a) => (statSync(a).isDirectory()
    ? readdirSync(a).filter((f) => f.endsWith('.jsonl')).sort().map((f) => path.join(a, f)) : [a]))
}

if (process.argv[1]?.endsWith('anim.mjs')) {
  const argv = process.argv.slice(2)
  const ri = argv.indexOf('--ref'), ci = argv.indexOf('--cmp')
  if (ri >= 0 && ci >= 0) {
    const cmpByName = new Map(files([argv[ci + 1]]).map((f) => [path.basename(f), f]))
    for (const rf of files([argv[ri + 1]])) {
      const cf = cmpByName.get(path.basename(rf))
      if (!cf) continue
      const a = parseTrace(readFileSync(rf, 'utf8')).frames, b = parseTrace(readFileSync(cf, 'utf8')).frames
      const sa = animSummary(a), sb = animSummary(b)
      const tb = new Map((sb.t90 ?? []).map((r) => [r.t, r]))
      console.log(JSON.stringify({
        file: path.basename(rf),
        whole: compareBlend(a, b),
        bySegment: segments(a).map((s) => ({ from: r4(s.from), to: r4(s.to), in: s.in, ...compareBlend(a, b, { from: s.from, to: s.to }) })),
        t90: (sa.t90 ?? []).map((r) => ({ t: r.t, in: r.in, ref: r.t90, cmp: tb.get(r.t)?.t90 ?? null })),
        steady: { ref: sa.steady ?? null, cmp: sb.steady ?? null },
        reverse: { ref: sa.reverseFrames ?? null, cmp: sb.reverseFrames ?? null },
        jumps: { ref: sa.jumps ?? null, cmp: sb.jumps ?? null },
      }))
    }
  } else {
    for (const f of files(argv)) {
      const { header, frames } = parseTrace(readFileSync(f, 'utf8'))
      console.log(JSON.stringify({ file: path.basename(f), client: header.client, scenario: header.scenario, fps: header.fps_target, animations: header.animations, ...animSummary(frames) }))
    }
  }
}
