// node --test anim-metrics/   (synthetic traces with known b, cadence, t90, reverse frames, jump phases)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  clipKey, phaseOf, blend, cadenceSeries, reverseStats, timeline, nonLoco, steady, t90s, compareBlend,
  modelEvents, stunSegments, jumpPhases, animSummary, segments,
} from './anim.mjs'

// frames at `fps` for `dur` s; dt jittered ±10 % (deterministic) unless jitter = 0.
// input(t) -> in; anim(t, dt, prev) -> extra.anim; extra(t, i) -> more extra; y(t), grounded(t), speed(t) (m/s along +z)
function mk({ fps = 60, dur = 3, jitter = 0.1, input = () => ({}), anim = null, extra = () => ({}), y = () => 0, grounded = () => true, speed = () => 0 }) {
  const frames = []
  let t = 0, z = 0, i = 0, seed = 7
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
  const state = {}
  while (t <= dur + 1e-9) {
    const dt = i === 0 ? 1 / fps : (1 / fps) * (1 + jitter * (2 * rnd() - 1))
    if (i > 0) t = jitter ? t + dt : i / fps // exact frame times without jitter (no float drift at event edges)
    if (t > dur) break
    const v = speed(t)
    z += v * (i === 0 ? 0 : dt)
    const inp = { fwd: 0, right: 0, walk: false, sprint: false, jump: false, ...input(t) }
    frames.push({
      type: 'frame', i, t, dt: i === 0 ? 0 : dt, in: inp, pos: [0, y(t), z], vel: [0, 0, v], grounded: grounded(t),
      extra: { ...(anim ? { anim: anim(t, i === 0 ? 0 : dt, state) } : {}), ...extra(t, i) },
    })
    i++
  }
  return frames
}

// shared-phase blend at b (Unity's 1D tree): neighbours of b get linear weights; phase advances at `cps` cycles/s
const blendAt = (b) => {
  const names = ['Idle', 'Walk', 'Jog', 'Run'], lo = Math.min(Math.floor(b), 2), u = b - lo
  return [{ clip: names[lo], w: 1 - u }, { clip: names[lo + 1], w: u }].filter((c) => c.w > 0)
}
const near = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg ?? ''} ${a} vs ${b} (±${eps})`)

test('clip keys and phases match across clients', () => {
  assert.equal(clipKey('DoubleJump_Base2.glb'), clipKey('Double_Jump_Base'))
  assert.equal(clipKey('assets/anim/Walk.glb'), 'walk')
  assert.equal(phaseOf(clipKey('Jog_Jump_Start')), 'jump_start')
  assert.equal(phaseOf(clipKey('Run_Jump_Fall_Loop')), 'jump_fall')
  assert.equal(phaseOf(clipKey('Long_Fall_Loop')), 'long_fall')
  assert.equal(phaseOf(clipKey('Gliding_AvatarStartRig')), 'glide_start')
  assert.equal(phaseOf(clipKey('Hard_Landing_Enter')), 'hard_landing')
  assert.equal(phaseOf(clipKey('Jog_Stop')), 'jog_stop')
  assert.equal(phaseOf(clipKey('Idle_Jump_End')), 'jump_end')
})

test('b: weighted index over the locomotion four, unnormalised weights, non-locomotion clips aside', () => {
  const f = (anim) => ({ extra: { anim } })
  near(blend(f([{ clip: 'Walk', w: 0.4, t: 0 }, { clip: 'Jog', w: 0.6, t: 0 }])), 1.6, 1e-9)
  near(blend(f([{ clip: 'Walk.glb', w: 2, t: 0 }, { clip: 'Jog.glb', w: 2, t: 0 }])), 1.5, 1e-9)
  near(blend(f([{ clip: 'Jog', w: 0.8 }, { clip: 'Jog_Stop', w: 0.2 }])), 2, 1e-9)
  assert.equal(blend(f([{ clip: 'Jump_Mid', w: 1 }])), null)
  assert.equal(blend({ extra: {} }), null)
  const frames = mk({ dur: 1, anim: (t) => (t < 0.5 ? [{ clip: 'Jog', w: 1, t: 0 }] : [{ clip: 'Jog', w: 0.75, t: 0 }, { clip: 'Jog_Stop', w: 0.25, t: 0 }]), jitter: 0 })
  const n = nonLoco(frames)
  near(n.nonLocoMax, 0.25, 1e-9); near(n.nonLocoTime, 0.5, 2 / 60 + 1e-6); near(n.nonLocoWeightTime.Jog_Stop, 0.125, 0.01)
})

test('cadence and stride: walk 1.0 c/s at 1.5 m/s, shared-phase walk/jog, at 30/60/144 fps with jitter', () => {
  for (const fps of [30, 60, 144]) {
    const walk = mk({ fps, dur: 2, input: () => ({ fwd: 1, walk: true }), speed: () => 1.5,
      anim: (t, dt, s) => { s.p = (s.p ?? 0.3) + dt * 1.0; return [{ clip: 'Walk', w: 1, t: s.p, speed: 1 }] } })
    const c = cadenceSeries(walk).filter((x) => x != null)
    assert.ok(c.length > walk.length - 3)
    for (const x of c) near(x, 1.0, 1e-6, `fps ${fps}`)
    const [st] = steady(walk)
    near(st.cadence, 1.0, 1e-6); near(st.stride, 1.5, 1e-3); near(st.b, 1, 1e-9)
    // Bevy today: walk clip at 0.6x (0.6 c/s) at 1.5 m/s -> stride 2.5 m
    const slow = mk({ fps, dur: 2, input: () => ({ fwd: 1, walk: true }), speed: () => 1.5,
      anim: (t, dt, s) => { s.p = (s.p ?? 0) + dt * 0.6; return [{ clip: 'Walk.glb', w: 1, t: s.p % 1, speed: 0.6 }] } })
    near(steady(slow)[0].stride, 2.5, 1e-3)
    // b = 1.5 (walk/jog half each, one shared phase at 1.25 c/s)
    const mix = mk({ fps, dur: 2, input: () => ({ fwd: 1 }), speed: () => 4.75,
      anim: (t, dt, s) => { s.p = (s.p ?? 0) + dt * 1.25; return blendAt(1.5).map((c) => ({ ...c, t: s.p, speed: 1 })) } })
    const sm = steady(mix)[0]
    near(sm.b, 1.5, 1e-9); near(sm.cadence, 1.25, 1e-6); near(sm.stride, 3.8, 1e-3)
  }
})

test('reverse frames: negative speed and falling phase', () => {
  const frames = mk({ fps: 60, dur: 2, jitter: 0, input: () => ({ fwd: 1 }),
    anim: (t, dt, s) => { const sp = t >= 1 && t < 1.5 ? -0.6 : 1; s.p = (s.p ?? 0) + dt * sp; return [{ clip: 'Jog', w: 1, t: s.p, speed: sp }] } })
  const r = reverseStats(frames)
  const expected = frames.filter((f) => f.t >= 1 && f.t < 1.5).length
  assert.equal(r.reverseFrames, expected)
  near(r.reverseFirstT, 1, 1 / 60)
  near(r.reverseTime, 0.5, 2 / 60 + 1e-6)
  assert.deepEqual(r.reverseClips, ['Jog'])
  assert.equal(r.phaseBackFrames, expected) // the phase steps back on the same frames (no speed needed)
  const noSpeed = frames.map((f) => ({ ...f, extra: { anim: f.extra.anim.map(({ speed, ...c }) => c) } }))
  assert.equal(reverseStats(noSpeed).reverseFrames, 0)
  assert.equal(reverseStats(noSpeed).phaseBackFrames, expected)
  assert.deepEqual(cadenceSeries(frames).filter((x) => x != null && x < 0).length, expected)
})

// Unity MovementBlend: MoveTowards(b, target, dt * max(5 |b - target|, 5)) (AnimationMovementBlendLogic.cs:27-42)
const unityB = (target) => (t, dt, s) => {
  const g = target(t)
  s.b = s.b ?? 0
  const step = dt * Math.max(5 * Math.abs(s.b - g), 5)
  s.b = Math.abs(g - s.b) <= step ? g : s.b + Math.sign(g - s.b) * step
  s.p = (s.p ?? 0) + dt
  return blendAt(s.b).map((c) => ({ ...c, t: s.p, speed: 1 }))
}

test('t90 per input change: linear ramp (walk start), Unity stop from run, exponential approach', () => {
  const gait = (t) => (t < 1 ? { fwd: 1, walk: true } : t < 2 ? { fwd: 1, sprint: true } : {})
  const target = (t) => (t < 1 ? 1 : t < 2 ? 3 : 0)
  for (const fps of [30, 60, 144]) {
    const frames = mk({ fps, dur: 3, jitter: 0, input: gait, anim: unityB(target) })
    const rows = t90s(frames)
    assert.equal(rows.length, 3)
    // walk start: 0 -> 1 at 5/s: 0.9 at 0.18 s (first frame at or after it)
    near(rows[0].t90, 0.18, 1 / fps + 1e-9, `fps ${fps} walk start`)
    assert.equal(rows[0].b0, 0); near(rows[0].target, 1, 1e-9); assert.ok(rows[0].settled)
    // walk -> run (1 -> 3): rate max(5*2, 5) = 10 falling to 5 -> reference by brute force in continuous time
    const ref = (b0, g) => { let b = b0, t = 0; const h = 1e-5; while ((b - b0) / (g - b0) < 0.9) { b += Math.sign(g - b) * h * Math.max(5 * Math.abs(b - g), 5); t += h } return t }
    near(rows[1].t90, ref(1, 3), 2 / fps, `fps ${fps} walk->run`)
    near(rows[2].t90, ref(3, 0), 2 / fps, `fps ${fps} run stop`)
    assert.equal(rows[2].in, 'none')
  }
  // exponential: b = 2 (1 - e^(-t/τ)), t90 = τ ln 10
  const tau = 0.12
  const exp = mk({ fps: 60, dur: 2, jitter: 0.1, input: () => ({ fwd: 1 }),
    anim: (t) => blendAt(2 * (1 - Math.exp(-t / tau))).map((c) => ({ ...c, t: 0 })) })
  near(t90s(exp)[0].t90, tau * Math.LN10, 1.2 / 60)
})

test('max |Δb| between clients: same Unity curve, cmp late by 0.1 s, different fps', () => {
  const gait = (t) => (t < 1.5 ? { fwd: 1 } : {})
  const ref = mk({ fps: 60, dur: 3, jitter: 0.1, input: gait, anim: unityB((t) => (t < 1.5 ? 2 : 0)) })
  const late = mk({ fps: 144, dur: 3, jitter: 0.1, input: gait, anim: unityB((t) => (t < 0.1 ? 0 : t < 1.6 ? 2 : 0)) })
  const same = mk({ fps: 144, dur: 3, jitter: 0.1, input: gait, anim: unityB((t) => (t < 1.5 ? 2 : 0)) })
  // expected: max over t of b(t) - b(t - 0.1) for the continuous-time start 0 -> 2 (rate max(5 |b - 2|, 5))
  const h = 1e-4, curve = [0]
  for (let k = 1; k * h <= 0.5; k++) { const b = curve[k - 1]; curve.push(Math.min(2, b + h * Math.max(5 * (2 - b), 5))) }
  const lag = Math.round(0.1 / h)
  const expected = Math.max(...curve.map((b, k) => b - (k >= lag ? curve[k - lag] : 0)))
  const start = compareBlend(ref, late, { from: 0, to: 0.5 })
  near(start.maxAbsDb, expected, 0.08, 'start window')
  const whole = compareBlend(ref, late)
  assert.ok(whole.maxAbsDb >= start.maxAbsDb && whole.maxAbsDb <= 1.2, `${whole.maxAbsDb}`)
  const sameDb = compareBlend(ref, same).maxAbsDb
  assert.ok(sameDb < 0.2, `${sameDb}`) // frame quantisation only: rate <= 10/s x one 60 fps frame
  assert.equal(compareBlend(ref, mk({ dur: 3 })).n, 0) // no anim: nothing compared
  assert.equal(segments(ref).length, 2)
})

test('dominant timeline: Idle -> Walk -> Jog crossfades', () => {
  const frames = mk({ fps: 60, dur: 2, jitter: 0, input: () => ({ fwd: 1 }), anim: (t) => blendAt(Math.min(2, t * 1.5)).map((c) => ({ ...c, t: 0 })) })
  const tl = timeline(frames)
  assert.deepEqual(tl.map((x) => x.clip), ['Idle', 'Walk', 'Jog'])
  near(tl[1].t, 1 / 3, 1 / 60 + 1e-6) // Walk weight passes Idle at b = 0.5
  near(tl[2].t, 1, 2 / 60 + 1e-6) // Jog passes Walk at b = 1.5 (a tie keeps Walk one frame)
})

// a standing jump: press 1.0, takeoff 1.05, apex 1.45 (1.2 m), land 1.85; Bevy-style LOCO with scene_tick on odd frames
function jumpTrace(fps) {
  const vy = 6, g = vy / 0.4
  const air = (t) => t >= 1.05 && t < 1.85
  const y = (t) => (air(t) ? vy * (t - 1.05) - 0.5 * g * (t - 1.05) ** 2 : 0)
  const clip = (t) => (t < 1.0 ? 'Idle' : t < 1.2 ? 'Jump_Start' : t < 1.4 ? 'Jump_Rise_Loop' : t < 1.6 ? 'Jump_Mid' : t < 1.85 ? 'Jump_Fall_Loop' : t < 2.12 ? 'Jump_End' : 'Idle')
  return mk({
    fps, dur: 3.2, jitter: 0, y, grounded: (t) => !air(t), input: (t) => ({ jump: t >= 1.0 && t < 1.1 }),
    anim: (t) => [{ clip: clip(t) + '.glb', w: 1, t: 0, speed: 1 }],
    extra: (t, i) => ({
      scene_tick: i % 2,
      // LOCO lags one reply: jump_count steps two frames after takeoff; stunned 2.2 .. 2.95 (dated late the same way)
      locomotion: { gait: 'idle', grounded: !air(t), jump_count: t >= 1.05 + 2 / fps && t < 1.85 + 2 / fps ? 1 : 0, glide: 'closed', stunned: t >= 2.2 + 2 / fps && t < 2.95 + 2 / fps, sliding: false, t: i },
    }),
  })
}

test('jump: phase sequence, apex and landing relative to the press; LOCO events shifted one reply back', () => {
  for (const fps of [30, 60, 144]) {
    const frames = jumpTrace(fps)
    const [j] = jumpPhases(frames)
    const f = 1 / fps + 1e-6
    near(j.takeoffT, 0.05, f); near(j.apexT, 0.45, f); near(j.landT, 0.85, f); near(j.apexH, 1.2, 0.02)
    assert.deepEqual(j.phases.map((p) => p.phase), ['jump_start', 'jump_rise', 'jump_mid', 'jump_fall', 'jump_end', 'idle'])
    near(j.firstAt.jump_mid, 0.4, f); near(j.firstAt.jump_fall, 0.6, f); near(j.firstAt.jump_end, 0.85, f)
    assert.equal(j.apexClip, 'Jump_Mid.glb'); assert.equal(j.landClip, 'Jump_End.glb')
    const up = j.model.find((e) => e.field === 'jumpCount' && e.to === 1)
    near(up.t, 0.05, 2 / fps + 1e-6, `fps ${fps} jump_count edge`)
    assert.ok(up.tRaw > up.t || up.tRaw == null)
    const st = stunSegments(frames)
    assert.equal(st.length, 1); near(st[0].t, 2.2, 2 / fps + 1e-6); near(st[0].dur, 0.75, 2 / fps + 1e-6)
  }
  // without the shift the edge stays where LOCO showed it
  const raw = modelEvents(jumpTrace(60), { locoShift: false }).find((e) => e.field === 'jumpCount')
  near(raw.t, 1.05 + 2 / 60, 1 / 60 + 1e-6)
})

test('Unity-style model fields and a double jump matching across clip names', () => {
  const frames = mk({ fps: 60, dur: 2, jitter: 0, input: (t) => ({ jump: (t >= 0.2 && t < 0.3) || (t >= 0.8 && t < 0.9) }),
    grounded: (t) => !(t >= 0.25 && t < 1.6), y: (t) => (t >= 0.25 && t < 1.6 ? 1 : 0),
    anim: (t) => [{ clip: t < 0.8 ? 'Jump_Start' : t < 1.4 ? 'Double_Jump_Base' : 'Jump_End', w: 1, t: 0 }],
    extra: (t) => ({ kind: 'idle', jump_count: t < 0.25 ? 0 : t < 0.85 ? 1 : t < 1.6 ? 2 : 0, glide: 'closed', anim_params: { IsStunned: false } }) })
  const s = animSummary(frames)
  assert.equal(s.model, 'unity')
  assert.equal(s.jumps.length, 2)
  assert.equal(s.jumps[1].firstAt.double_jump, 0)
  const ev = s.jumps[0].model.filter((e) => e.field === 'jumpCount').map((e) => [e.from, e.to])
  assert.deepEqual(ev, [[0, 1]])
  const bevyName = frames.map((f) => ({ ...f, extra: { ...f.extra, anim: f.extra.anim.map((c) => ({ ...c, clip: c.clip.replace('Double_Jump_Base', 'DoubleJump_Base2.glb') })) } }))
  assert.equal(animSummary(bevyName).jumps[1].firstAt.double_jump, 0)
})

test('summary on a trace without extra.anim keeps only model metrics', () => {
  const s = animSummary(jumpTrace(60))
  assert.equal(s.hasAnim, true)
  const noAnim = jumpTrace(60).map((f) => ({ ...f, extra: { ...f.extra, anim: undefined } }))
  const n = animSummary(noAnim)
  assert.equal(n.hasAnim, false); assert.equal(n.model, 'loco'); assert.equal(n.stuns.length, 1); assert.equal(n.jumps.length, 1)
  assert.equal(n.t90, undefined)
})

test('Unity cross-check: b from clip weights vs anim_params.MovementBlend', () => {
  const frames = mk({ fps: 60, dur: 1, jitter: 0, input: () => ({ fwd: 1 }),
    anim: (t) => blendAt(Math.min(2, 4 * t)).map((c) => ({ ...c, t: 0 })),
    extra: (t) => ({ jump_count: 0, glide: 'closed', anim_params: { MovementBlend: Math.min(2, 4 * t) + (t > 0.9 ? 0.05 : 0), IsStunned: false } }) })
  near(animSummary(frames).maxAbsBMinusMovementBlend, 0.05, 1e-9)
})
