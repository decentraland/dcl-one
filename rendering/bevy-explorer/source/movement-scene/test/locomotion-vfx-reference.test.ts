// The movement effects' configs against the reference client's numbers (fixtures/reference-vfx.ts), through the model
// of the engine's particles (particle-model.ts). Only what a model without pixels can answer: how big the particles'
// quads are and how much of a quad the texture draws, how long they live and show, which sprite frame each engine
// frame shows, and for the glider's wind how many streaks show at once. Where a puff shows next to the avatar, how high
// it rises, the ring's width over time, colour and brightness need a render and are checked there.
//
// A check the current effects miss is listed by name in KNOWN_GAPS and runs inverted: it fails once the gap closes, so
// the name comes off the list and the check holds from then on.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Quaternion, Vector3 } from '@dcl/sdk/math'
import {
  DUST, DUST_FRAMES, DUST_INTERVAL, FOOT_DUST, GLIDER_WIND, JOG_DUST, RING, ringSheet, RUN_DUST, WIND_PARTICLES,
} from '../src/locomotion-vfx'
import { DUST_MELT, LUMP_EXTENT, Melt, RING_MELT, STREAK_HALF_WIDTH, STREAK_SEEN_LENGTH, STREAK_WIDTH } from '../tools/textures'
import { FRAME_SPACING_MS, Range, REFERENCE, Stat } from './fixtures/reference-vfx'
import { colourAt, Draws, Emitter, emitterOf, frameAt, GRAVITY, Particle, run, sizeAt, spawn, step } from './particle-model'
import { seeded } from './random'

// The checks the current effects miss, by name.
const KNOWN_GAPS = new Set<string>([])

const named = new Set<string>()
// A check by its name: it holds, or, listed in KNOWN_GAPS, it still misses. `gap` says by how much, either way.
function check(name: string, ok: boolean, gap: string) {
  assert.ok(!named.has(name), `two checks named ${name}`)
  named.add(name)
  if (KNOWN_GAPS.has(name)) {
    test(`${name} (known gap: ${gap})`, () => assert.ok(!ok, `the gap has closed: take "${name}" off KNOWN_GAPS`))
  } else {
    test(name, () => assert.ok(ok, gap))
  }
}

const FPS = 60
const frames = (seconds: number, fps = FPS) => Array.from({ length: Math.ceil(seconds * fps) + 1 }, () => 1 / fps)
const within = (x: number, [lo, hi]: Range, tolerance = 0) => x >= lo - tolerance && x <= hi + tolerance
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2
}
const f2 = (x: number) => x.toFixed(2)
const f3 = (x: number) => x.toFixed(3)

// Many spawns of an effect at the origin, heading +z (the avatar's forward), from seeded draws.
function puffs(ps: Parameters<typeof emitterOf>[0], rotation: Quaternion.ReadonlyQuaternion, n = 400, seed = 7) {
  const em = emitterOf(ps)
  const draw = seeded(seed)
  const out: Particle[][] = []
  for (let i = 0; i < n; i++) {
    const d: Draws = { radius: draw(), around: draw(), speed: draw(), size: draw(), colour: draw() }
    out.push(run(spawn(em, Vector3.Zero(), rotation, d), em, frames(em.lifetime)))
  }
  return { em, paths: out }
}

// how an effect's lump melts over its life: the ring's sheets or the dust's
type Effect = typeof DUST
const meltOf = ({ sheet }: Effect): Melt => (sheet === ringSheet ? RING_MELT : DUST_MELT)
// m: the size of a lump at a particle's state, its larger side as the reference's lumps are measured: its quad times
// the share of its tile the sheet's frame draws
const lumpSeen = (p: Particle, em: Emitter, melt: Melt) => sizeAt(p, em) * LUMP_EXTENT * melt.size[frameAt(p, em)]
// whether the sheet's frame at that state is at least half opaque
const shown = (p: Particle, em: Emitter, melt: Melt) => melt.opacity[frameAt(p, em)] >= 0.5

// ---------------------------------------------------------------- the model and what it leaves out

test('the model integrates gravity as the engine does: one semi-implicit Euler step per frame', () => {
  // a ball thrown 4 m/s at 60 degrees up, gravity 1, for 0.7 s at 60 and at 30 frames a second
  const em = emitterOf({
    lifetime: 1, gravity: 1, initialVelocitySpeed: { start: 4, end: 4 }, shape: { $case: 'cone', cone: { radius: 0 } },
  } as any)
  const rotation = Quaternion.fromEulerDegrees(-60, 0, 0)
  for (const fps of [60, 30]) {
    const p = spawn(em, Vector3.Zero(), rotation, { radius: 0, around: 0, speed: 0, size: 0 })
    const v0 = Vector3.clone(p.velocity)
    const dt = 1 / fps
    const n = Math.round(0.7 * fps)
    for (let i = 0; i < n; i++) step(p, em, dt)
    const t = n * dt
    // the closed form, and the bias of the step: the velocity is updated first, so each step falls g dt² further
    const closed = v0.y * t - (GRAVITY * t * t) / 2
    const euler = closed - (GRAVITY * t * dt) / 2
    assert.ok(Math.abs(p.position.y - euler) < 1e-9, `${p.position.y} m vs ${euler} m at ${fps} fps`)
    assert.ok(Math.abs(p.position.y - closed) > 0.01, 'the step bias is there to see')
    assert.ok(Math.abs(p.position.z - v0.z * t) < 1e-9, 'no force across')
  }
})

test('the model colours a particle as the engine does: its initial colour, drawn at its spawn, times its colour over life', () => {
  const em = emitterOf({
    lifetime: 1, shape: { $case: 'cone', cone: {} },
    initialColor: { start: { r: 1, g: 0, b: 0, a: 1 }, end: { r: 0, g: 0, b: 1, a: 0.5 } },
    colorOverTime: { start: { r: 1, g: 1, b: 1, a: 1 }, end: { r: 1, g: 1, b: 1, a: 0 } },
  } as any)
  const p = spawn(em, Vector3.Zero(), Quaternion.Identity(), { radius: 0, around: 0, speed: 0, size: 0, colour: 0.5 })
  step(p, em, 0.5)
  const [r, g, b, a] = colourAt(p, em)
  // sRGB 1 and 0 are linear 1 and 0: halfway between red and blue, three quarters opaque, at half its fade
  assert.deepEqual([r, g, b].map(f3), ['0.500', '0.000', '0.500'])
  assert.equal(f3(a), f3(0.75 * 0.5))
  const plain = emitterOf({ lifetime: 1, shape: { $case: 'cone', cone: {} } } as any)
  const q = spawn(plain, Vector3.Zero(), Quaternion.Identity(), { radius: 0, around: 0, speed: 0, size: 0 })
  assert.deepEqual(colourAt(q, plain), [1, 1, 1, 1], 'white without either')
})

test('the model knows only a cone; every effect is one', () => {
  assert.throws(() => emitterOf({ lifetime: 1 } as any), /only a cone/, 'a point emitter')
  assert.throws(() => emitterOf({ lifetime: 1, shape: { $case: 'sphere', sphere: {} } } as any), /only a cone/)
  for (const ps of [DUST.particles, RING.particles, FOOT_DUST.particles, JOG_DUST.particles, RUN_DUST.particles, WIND_PARTICLES]) {
    assert.equal(ps.shape?.$case, 'cone')
  }
})

test("the movement effects use no forces and no velocity limit: their particles' paths are straight lines the model gives exactly", () => {
  for (const ps of [DUST.particles, RING.particles, FOOT_DUST.particles, JOG_DUST.particles, RUN_DUST.particles, WIND_PARTICLES]) {
    assert.equal(ps.gravity ?? 0, 0)
    assert.equal(ps.additionalForce, undefined)
    assert.equal(ps.limitVelocity, undefined)
  }
})

// ---------------------------------------------------------------- lifetimes

test("the dust's and the ring's lumps live within the reference's lifetimes, and nothing of the ring shows once the reference's is gone", () => {
  for (const { particles } of [DUST, FOOT_DUST, JOG_DUST, RUN_DUST]) {
    assert.ok(within(particles.lifetime!, REFERENCE.walk.code.lifetime), `${particles.lifetime} s`)
  }
  const { lifetime } = RING.particles
  assert.ok(within(lifetime!, REFERENCE.airJumpRing.code.lifetime), `${lifetime} s`)
  // s: the end of the last frame of the ring's sheet that draws anything
  const shows = RING_MELT.opacity.filter((a) => a > 0).length * lifetime! / DUST_FRAMES
  assert.ok(shows <= REFERENCE.airJumpRing.seen.goneBy, `the ring shows until ${shows.toFixed(3)} s`)
})

test("a jump's and a landing's puffs keep the reference's least time between two", () => {
  assert.equal(DUST_INTERVAL, REFERENCE.jump.code.interval)
  assert.equal(DUST_INTERVAL, REFERENCE.landing.code.interval)
})

// s: how long a lump shows at least half opaque, from its spawn's frame to the frame after its last such frame
function halfOpaqueTime(effect: Effect) {
  const { em, paths } = puffs(effect.particles, Quaternion.Identity(), 1)
  const last = paths[0].filter((p) => shown(p, em, meltOf(effect))).pop()!
  return last.age + 1 / FPS
}

// ms: how long a lump that shows for `shows` s is seen as the reference's are measured: the capture frames, a frame
// spacing apart from a phase drawn evenly, that fall while it shows, times the spacing; the median over the phases
function seenMs(shows: number) {
  const counts = Array.from({ length: 1000 }, (_, i) => Math.max(Math.ceil((1000 * shows) / FRAME_SPACING_MS - (i + 0.5) / 1000), 0))
  return FRAME_SPACING_MS * median(counts)
}

for (const [name, effect, stat] of [
  ['walk', FOOT_DUST, REFERENCE.walk.measured.visible_ms],
  ['jog', JOG_DUST, REFERENCE.jog.measured.visible_ms],
  ['run', RUN_DUST, REFERENCE.run.measured.visible_ms],
  ['jump', DUST, REFERENCE.jump.measured.visible_ms],
  ['landing', DUST, REFERENCE.landing.measured.visible_ms],
  ['air jump ring', RING, REFERENCE.airJumpRing.measured.visible_ms],
] as [string, Effect, Stat][]) {
  // the reference's visible time counts whole capture frames: as many of ours, to the median's sampling noise (twice
  // its standard error) and at least half a frame spacing
  const ours = seenMs(halfOpaqueTime(effect))
  const tol = Math.max(2 * stat.se, FRAME_SPACING_MS / 2)
  check(`${name}: a lump shows as long as the reference's`, Math.abs(ours - stat.median) <= tol,
    `${ours.toFixed(0)} ms seen at least half opaque vs the reference's ${stat.median} ms, ${tol.toFixed(0)} ms either way`)
}

// ---------------------------------------------------------------- sizes

// m: the lumps' seen widths: on the first frame a capture sees them, which comes 0 to one frame spacing after their
// spawn, evenly; and over every frame they show
function lumpSizes(effect: Effect) {
  const { em, paths } = puffs(effect.particles, Quaternion.Identity())
  const melt = meltOf(effect)
  const phase = seeded(11)
  const first = paths.map((path) => {
    const at = Math.floor((phase() * FRAME_SPACING_MS * FPS) / 1000)
    return lumpSeen(path[Math.min(at, path.length - 1)], em, melt)
  })
  const all = paths.flatMap((path) => path.filter((p) => shown(p, em, melt)).map((p) => lumpSeen(p, em, melt)))
  return { first, largest: Math.max(...all) }
}

for (const [name, effect, range, stat] of [
  ['walk', FOOT_DUST, REFERENCE.walk.seen.lumpSize, REFERENCE.walk.measured.firstLumpSize],
  ['jog', JOG_DUST, REFERENCE.jog.seen.lumpSize, REFERENCE.jog.measured.firstLumpSize],
  ['run', RUN_DUST, REFERENCE.run.seen.lumpSize, REFERENCE.run.measured.firstLumpSize],
  ['jump', DUST, REFERENCE.jump.seen.lumpSize, REFERENCE.jump.measured.firstLumpSize],
  // the landing's hand-read lump came from one burst: only its measured median
  ['landing', DUST, undefined, REFERENCE.landing.measured.firstLumpSize],
] as [string, Effect, Range | undefined, Stat][]) {
  const { first, largest } = lumpSizes(effect)
  const smallest = Math.min(...first)
  // a single lump within the reference's range of single lumps, 2 cm either way: the largest over its life, and the
  // smallest as it is first seen, before it melts
  if (range !== undefined) {
    check(`${name}: no lump larger than the reference's largest`, largest <= range[1] + 0.02,
      `the largest ${f3(largest)} m vs the reference's ${f2(range[1])} m`)
    check(`${name}: no lump smaller than the reference's smallest`, smallest >= range[0] - 0.02,
      `the smallest first seen ${f3(smallest)} m vs the reference's ${f2(range[0])} m`)
  }
  // the first-seen median within the measured median's sampling noise (twice its standard error, at least 3 cm)
  const m = median(first)
  const tol = Math.max(0.03, 2 * stat.se)
  check(`${name}: lumps first seen as large as the reference's`, Math.abs(m - stat.median) <= tol,
    `${f3(m)} m (median) vs the reference's ${f3(stat.median)} m, ${f3(tol)} m either way`)
}

// ---------------------------------------------------------------- the glider's wind

// m: a streak's half-opaque length and width at its quad's size (tools/textures.ts streakAlpha): along it
// STREAK_SEEN_LENGTH of the quad (textures.test.ts measures the baked streak), across it (1 - a²)² of
// STREAK_HALF_WIDTH texels of STREAK_WIDTH. The emitter's scale squashes its streaks' places and travel up and down
// only (locomotion-vfx.test.ts checks it); the quad is unscaled.
const STREAK_LENGTH_SHARE = STREAK_SEEN_LENGTH
const STREAK_WIDTH_SHARE = (2 * STREAK_HALF_WIDTH * Math.sqrt(1 - Math.SQRT1_2)) / STREAK_WIDTH

// A streak's states over its life, in the emitter's own space, and those at least half as opaque as at its start: the
// streaks a frame shows.
function windStreaks() {
  const em = emitterOf(WIND_PARTICLES)
  const draw = seeded(3)
  const states: Particle[] = []
  for (let i = 0; i < 400; i++) {
    const d: Draws = { radius: draw(), around: draw(), speed: draw(), size: draw(), colour: draw() }
    states.push(...run(spawn(em, Vector3.Zero(), Quaternion.Identity(), d), em, frames(em.lifetime)))
  }
  const opacity = (p: Particle) => colourAt(p, em)[3]
  const seen = states.filter((p) => opacity(p) >= 0.5 * opacity({ ...p, age: 0 }))
  return { em, states, seen }
}

{
  const { em, states, seen } = windStreaks()
  const w = median(seen.map((p) => sizeAt(p, em) * STREAK_WIDTH_SHARE))
  const l = median(seen.map((p) => sizeAt(p, em) * STREAK_LENGTH_SHARE))
  // both sides' streaks a second, times how long each shows
  const showing = 2 * WIND_PARTICLES.rate! * em.lifetime * (seen.length / states.length)
  const ref = REFERENCE.gliderWind
  check('the wind: a streak is as thin as the reference\'s', Math.abs(w - ref.seen.width) <= 0.01,
    `${f3(w)} m wide (median while it shows, half opaque) vs ${ref.seen.width} m`)
  check('the wind: a streak is as long as the reference\'s', within(l, ref.seen.length),
    `${f2(l)} m long (median while it shows, half opaque) vs ${ref.seen.length[0]} to ${ref.seen.length[1]} m`)
  check('the wind: a streak lives as long as the reference\'s', Math.abs(em.lifetime - ref.code.lifetime) <= 0.1,
    `${em.lifetime} s vs ${ref.code.lifetime} s`)
  check('the wind: as many streaks show at once as the reference\'s', within(showing, ref.seen.streaks),
    `${f2(showing)} at once (both sides) vs ${ref.seen.streaks[0]} to ${ref.seen.streaks[1]}`)
}

test('every known gap names a check', () => {
  for (const name of KNOWN_GAPS) assert.ok(named.has(name), `no check named ${name}`)
})
