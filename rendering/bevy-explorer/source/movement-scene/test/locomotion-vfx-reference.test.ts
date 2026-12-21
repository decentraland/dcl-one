// The movement effects' configs against the reference client's numbers (fixtures/reference-vfx.ts), read from the
// configs and the sheets' own numbers alone: how long the lumps live, how long a sheet shows a lump at least half
// opaque, the least time between two puffs, and how big a lump is drawn from its config's sizes and its sheet's frames.
// Nothing here models how the engine moves, sizes or colours a particle: where a puff shows next to the avatar, how
// high it rises, the ring's width over time, colour and brightness need a render and are checked there.
//
// A check the current effects miss is listed by name in KNOWN_GAPS and runs inverted: it fails once the gap closes, so
// the name comes off the list and the check holds from then on.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DUST, DUST_INTERVAL, FOOT_DUST, JOG_DUST, RING, ringSheet, RUN_DUST } from '../src/locomotion-vfx'
import { DUST_FRAMES } from '../src/lump-sheets'
import { DUST_MELT, LUMP_EXTENT, Melt, RING_MELT } from '../tools/textures'
import { FRAME_SPACING_MS, Range, REFERENCE, Stat } from './fixtures/reference-vfx'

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

const within = (x: number, [lo, hi]: Range, tolerance = 0) => x >= lo - tolerance && x <= hi + tolerance
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2
}
const f2 = (x: number) => x.toFixed(2)
const f3 = (x: number) => x.toFixed(3)
// `n` points evenly across [0, 1), each in the middle of its share
const even = (n: number) => Array.from({ length: n }, (_, i) => (i + 0.5) / n)

// how an effect's lump melts over its life: the ring's sheets or the dust's
type Effect = typeof DUST
const meltOf = ({ sheet }: Effect): Melt => (sheet === ringSheet ? RING_MELT : DUST_MELT)
// s: how long each frame of an effect's sheet shows, from its config's frame rate
const frameTime = ({ particles }: Effect) => 1 / particles.spriteSheet!.framesPerSecond!
// m: the size of a lump drawn on a quad `quad` m across in a sheet's frame, its larger side as the reference's lumps
// are measured: the quad times the share of its tile the frame draws
const lumpSeen = (quad: number, melt: Melt, frame: number) => quad * LUMP_EXTENT * melt.size[frame]
// the frames of a sheet that are at least half opaque
const shownFrames = (melt: Melt) => melt.opacity.flatMap((a, frame) => (a >= 0.5 ? [frame] : []))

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

// s: how long a lump's sheet shows it at least half opaque, from its first frame to the end of the last such frame
const halfOpaqueTime = (effect: Effect) => (Math.max(...shownFrames(meltOf(effect))) + 1) * frameTime(effect)

// ms: how long a lump that shows for `shows` s is seen as the reference's are measured: the capture frames, a frame
// spacing apart from a phase drawn evenly, that fall while it shows, times the spacing; the median over the phases
function seenMs(shows: number) {
  const counts = even(1000).map((phase) => Math.max(Math.ceil((1000 * shows) / FRAME_SPACING_MS - phase), 0))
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

// m: a lump's seen widths, from its config's sizes and its sheet's frames: the largest over the frames it shows at
// least half opaque; the smallest as it is first seen, the smallest quad on the frame within a frame spacing of its
// spawn that draws it smallest; and as first seen, 0 to one frame spacing after its spawn, for sizes across the
// config's range and capture phases across the spacing, evenly
function lumpSizes(effect: Effect) {
  const melt = meltOf(effect)
  const { start, end } = effect.particles.initialSize!
  const largest = Math.max(...shownFrames(melt).map((frame) => lumpSeen(end, melt, frame)))
  const spacing = FRAME_SPACING_MS / 1000
  const frameSeen = (phase: number) => Math.min(Math.floor((phase * spacing) / frameTime(effect)), DUST_FRAMES - 1)
  const firstFrames = Array.from({ length: frameSeen(1) + 1 }, (_, frame) => frame)
  const smallest = Math.min(...firstFrames.map((frame) => lumpSeen(start, melt, frame)))
  const first = even(40).flatMap((size) =>
    even(40).map((phase) => lumpSeen(start + (end - start) * size, melt, frameSeen(phase))))
  return { first, largest, smallest }
}

for (const [name, effect, range, stat] of [
  ['walk', FOOT_DUST, REFERENCE.walk.seen.lumpSize, REFERENCE.walk.measured.firstLumpSize],
  ['jog', JOG_DUST, REFERENCE.jog.seen.lumpSize, REFERENCE.jog.measured.firstLumpSize],
  ['run', RUN_DUST, REFERENCE.run.seen.lumpSize, REFERENCE.run.measured.firstLumpSize],
  ['jump', DUST, REFERENCE.jump.seen.lumpSize, REFERENCE.jump.measured.firstLumpSize],
  // the landing's hand-read lump came from one burst: only its measured median
  ['landing', DUST, undefined, REFERENCE.landing.measured.firstLumpSize],
] as [string, Effect, Range | undefined, Stat][]) {
  const { first, largest, smallest } = lumpSizes(effect)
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

test('every known gap names a check', () => {
  for (const name of KNOWN_GAPS) assert.ok(named.has(name), `no check named ${name}`)
})
