// The locomotion effects' textures, which `node tools/write-textures.ts` bakes to assets/textures. The tests check that
// the committed textures are these.
import { crc32, deflateSync, inflateSync } from 'node:zlib'

export type Image = { width: number; height: number; rgba: Uint8Array }

// ---------------------------------------------------------------- the dust's lump

// The dust's and the air jump ring's particle: a sprite sheet of one lump of dust over a particle's life, DUST_FRAMES
// frames in DUST_TILES columns and rows, each LUMP_TILE texels square, the first at the top left. The lump is a solid
// round cone with lumpy sides: a pale blue grey top with a white gloss, a lilac lower third under a clear, wavy change
// of tone, a pale blue rim, a thin soft edge and a faint glow around it. The particle's colour multiplies it.
export const DUST_TILES = { x: 4, y: 2 } as const
export const DUST_FRAMES = DUST_TILES.x * DUST_TILES.y
export const LUMP_TILE = 128

// Frame by frame: the lump's size in its tile, grown at once, held, then shrinking while it is still opaque, so the
// lumps of a puff come apart before they go; its opacity, held until it is small; and a little squash and lean, so it
// tumbles as it goes. By its last two frames the lump is all but gone, so that at a frame rate too low to draw the
// last frame the lump still melts instead of vanishing.
export const LUMP_SIZE = [0.9, 1, 1, 0.9, 0.72, 0.5, 0.28, 0.1]
export const LUMP_OPACITY = [1, 1, 1, 1, 1, 0.9, 0.2, 0]
// the lump's width, half opaque, at its full size, over its tile's
export const LUMP_WIDTH = 0.81
const SQUASH = [1, 1.04, 0.98, 1.02, 0.98, 1.02, 0.98, 1]
const LEAN = [0, 0.03, 0.06, 0.04, 0.02, -0.02, -0.04, -0.05]

type V3 = [number, number, number]
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const unit = (a: V3): V3 => {
  const l = Math.sqrt(dot(a, a))
  return [a[0] / l, a[1] / l, a[2] / l]
}
const clamp01 = (x: number) => Math.min(Math.max(x, 0), 1)
const smooth = (t: number) => t * t * (3 - 2 * t)
const mix = (a: number, b: number, t: number) => a + (b - a) * t
const mix3 = (a: V3, b: V3, t: number): V3 => [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)]
// from 0 at `a` to 1 at `b`, smoothly
const ramp = (a: number, b: number, x: number) => smooth(clamp01((x - a) / (b - a)))

// Value noise from -1 to 1 on a lattice. Integer hashing, arithmetic and square roots only, here and in the lump, so
// every machine bakes the same texels.
function lattice(x: number, y: number, z: number): number {
  let h = Math.imul(x, 0x27d4eb2d) ^ Math.imul(y, 0x165667b1) ^ Math.imul(z, 0x1b873593)
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d)
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39)
  return ((h ^ (h >>> 15)) >>> 0) / 0x7fffffff - 1
}
function noise(x: number, y: number, z: number): number {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z)
  const fx = smooth(x - ix), fy = smooth(y - iy), fz = smooth(z - iz)
  const at = (dx: number, dy: number, dz: number) => lattice(ix + dx, iy + dy, iz + dz)
  return mix(
    mix(mix(at(0, 0, 0), at(1, 0, 0), fx), mix(at(0, 1, 0), at(1, 1, 0), fx), fy),
    mix(mix(at(0, 0, 1), at(1, 0, 1), fx), mix(at(0, 1, 1), at(1, 1, 1), fx), fy),
    fz,
  )
}

// The smooth union of two distances.
function blend(a: number, b: number, k: number): number {
  const h = clamp01(0.5 + (0.5 * (b - a)) / k)
  return b + (a - b) * h - k * h * (1 - h)
}
const sphere = (p: V3, c: V3, r: number) => Math.sqrt((p[0] - c[0]) ** 2 + (p[1] - c[1]) ** 2 + (p[2] - c[2]) ** 2) - r
function ellipsoid(p: V3, c: V3, r: V3): number {
  const q: V3 = [(p[0] - c[0]) / r[0], (p[1] - c[1]) / r[1], (p[2] - c[2]) / r[2]]
  return (Math.sqrt(dot(q, q)) - 1) * Math.min(r[0], r[1], r[2])
}

// The tile's units to one of the lump's own, at its full size: the lump fills its tile's circle with room for its lean.
const LUMP_FIT = 1.1
// its own units: the base's half width, which sets LUMP_WIDTH
const BASE = 0.7
const scale = (frame: number) => LUMP_SIZE[frame] * LUMP_FIT
// A frame's point in the lump's own units: the lump at its full size, upright.
const own = (p: V3, frame: number): V3 => {
  const size = scale(frame)
  return [(p[0] - LEAN[frame] * (p[1] + 0.6)) / size, (p[1] / size) * SQUASH[frame], p[2] / size]
}
// The lump's foot and crown, in its own units.
const FOOT = -0.76, CROWN = 0.73
// The knobs on the lump's sides and crown: each a centre and a radius, in its own units.
const KNOBS: [V3, number][] = [
  [[-0.5, -0.1, 0.15], 0.12],
  [[0.35, 0.2, 0.12], 0.11],
  [[-0.17, 0.52, 0.1], 0.09],
  [[0.6, -0.34, 0.12], 0.11],
  [[-0.3, 0.28, 0.14], 0.1],
]

// The lump's distance at `p`, in a frame's units (its tile from -1 to 1, y up, z towards the viewer): a round cone, a
// wide base that narrows to a small round crown, its sides lumpy with knobs and bumps.
function lumpDistance(p: V3, frame: number): number {
  const q = own(p, frame)
  let d = ellipsoid(q, [0, -0.43, 0], [BASE, 0.33, 0.6])
  d = blend(d, sphere(q, [0, -0.16, 0], 0.48), 0.18)
  d = blend(d, sphere(q, [-0.01, 0.18, 0], 0.33), 0.18)
  d = blend(d, sphere(q, [-0.03, 0.52, 0], 0.19), 0.18)
  for (const [centre, radius] of KNOBS) d = blend(d, sphere(q, centre, radius), 0.08)
  const bumps = 0.035 * noise(q[0] * 3 + 11, q[1] * 3, q[2] * 3) + 0.012 * noise(q[0] * 8, q[1] * 8 + 5, q[2] * 8)
  return (d + bumps) * scale(frame)
}

// The light: from above, a little left and in front.
const LIGHT = unit([-0.45, 0.8, 0.45])
const HALF = unit([LIGHT[0], LIGHT[1], LIGHT[2] + 1])
// sRGB: the top in shade and in the light, the lilac under the change of tone, the underside, the specks over the
// change of tone, the rim, the soft edge and the glow (the display shows a lump's palest parts as pale blue, so white
// is kept for small patches), and the gloss and the scattered specks
const TOP: V3 = [143 / 255, 153 / 255, 190 / 255]
const TOP_LIT: V3 = [190 / 255, 200 / 255, 1]
const LILAC: V3 = [161 / 255, 145 / 255, 186 / 255]
const UNDER: V3 = [152 / 255, 146 / 255, 186 / 255]
const SPECK: V3 = [240 / 255, 236 / 255, 248 / 255]
const RIM: V3 = [208 / 255, 218 / 255, 1]
const WHITE: V3 = [1, 1, 1]
// the gloss's tightness (its power, 2 to this), and how far the surface turns from the viewer where the rim starts and
// where it is full
const GLOSS = 6
const RIM_FROM = 0.42, RIM_FULL = 0.2
// the tile's units: the soft edge outside the lump, thin so that the lump's lumpy outline stays
const FEATHER = 0.05
// the glow around the lump, which softens its edge at the few pixels it is drawn at: how far it reaches, in the tile's
// units, and its opacity at the lump
const GLOW = 0.3, GLOW_OPACITY = 0.06

// The lump's sRGB colour and opacity where a ray from the viewer through the frame's point (x, y) meets it; where the
// ray passes it within FEATHER or GLOW, the rim's colour, fainter the farther; undefined beyond.
function lumpColour(x: number, y: number, frame: number): [number, number, number, number] | undefined {
  // the lump lies within its tile's circle
  if (x * x + y * y > 1) return undefined
  let z = 1.2
  let d = 1
  let nearest = 1
  for (let i = 0; i < 64 && z > -1.2 && d >= 0.002; i++) {
    d = lumpDistance([x, y, z], frame)
    nearest = Math.min(nearest, d)
    if (d >= 0.002) z -= d * 0.8
  }
  if (d >= 0.002) {
    const edge = 1 - clamp01(nearest / (FEATHER * LUMP_SIZE[frame]))
    // the glow fades out before the tile's circle
    const glow = GLOW_OPACITY * (1 - clamp01(nearest / (GLOW * LUMP_SIZE[frame]))) * ramp(1, 0.8, x * x + y * y)
    const opacity = Math.max(edge * edge, glow)
    return opacity > 0 ? [RIM[0], RIM[1], RIM[2], opacity] : undefined
  }
  const e = 0.004
  const n = unit([
    lumpDistance([x + e, y, z], frame) - lumpDistance([x - e, y, z], frame),
    lumpDistance([x, y + e, z], frame) - lumpDistance([x, y - e, z], frame),
    lumpDistance([x, y, z + e], frame) - lumpDistance([x, y, z - e], frame),
  ])
  const q = own([x, y, z], frame)
  const diffuse = clamp01(dot(n, LIGHT))
  // the height on the lump, 0 at its foot to 1 at its crown, and the height of the change of tone there
  const height = clamp01((q[1] - FOOT) / (CROWN - FOOT))
  const change = 0.4 + 0.035 * noise(q[0] * 3 + 3, 7, q[2] * 3) + 0.06 * q[0]
  const upper = mix3(TOP, TOP_LIT, ramp(0.55, 0.98, diffuse))
  const lower = mix3(LILAC, UNDER, ramp(0.25, 0.85, -n[1]))
  let colour = mix3(lower, upper, ramp(change - 0.035, change + 0.035, height))
  // specks: a broken line of them over the change of tone, and a scatter on the lit top
  const line = 1 - clamp01(Math.abs(height - change - 0.055) / 0.03)
  const dashes = ramp(0.05, 0.2, noise(q[0] * 11 + 2, q[1] * 14, q[2] * 11 + 9))
  const scatter = ramp(0.5, 0.62, noise(q[0] * 8 + 5, q[1] * 8 + 3, q[2] * 8)) * ramp(change + 0.1, change + 0.2, height)
  colour = mix3(colour, SPECK, 0.5 * line * dashes)
  colour = mix3(colour, WHITE, scatter * ramp(0.2, 0.6, diffuse))
  // a gloss on the lit shoulders above the change of tone, wide enough to stay white at a few pixels, and the rim
  // where the surface turns away, a little broken
  let gloss = clamp01(dot(n, HALF))
  for (let i = 0; i < GLOSS; i++) gloss *= gloss
  colour = mix3(colour, WHITE, clamp01(1.5 * gloss) * ramp(change - 0.02, change + 0.1, height))
  const broken = 0.6 + 0.4 * ramp(-0.1, 0.25, noise(q[0] * 8 + 4, q[1] * 8, q[2] * 8 + 1))
  colour = mix3(colour, RIM, broken * ramp(RIM_FROM, RIM_FULL, clamp01(n[2])))
  return [colour[0], colour[1], colour[2], 1]
}

// A texel of a frame, (u, v) from 0 to 1 across its tile from its top left: the mean colour of 3 by 3 rays through it,
// each by its opacity, as opaque as their mean; undefined where none meets the lump or its soft edge.
function lumpTexel(u: number, v: number, frame: number): [number, number, number, number] | undefined {
  const sum: V3 = [0, 0, 0]
  let opacity = 0
  const n = 3
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const colour = lumpColour(2 * (u + (i + 0.5) / n / LUMP_TILE) - 1, 1 - 2 * (v + (j + 0.5) / n / LUMP_TILE), frame)
      if (colour === undefined) continue
      opacity += colour[3]
      for (let c = 0; c < 3; c++) sum[c] += colour[c] * colour[3]
    }
  }
  if (opacity === 0) return undefined
  const channel = (c: number) => Math.round((255 * sum[c]) / opacity)
  return [channel(0), channel(1), channel(2), Math.round((255 * LUMP_OPACITY[frame] * opacity) / (n * n))]
}

// The engine filters a texture's texels before it blends them by their opacity, so a clear texel's colour bleeds into
// its opaque neighbours': a black one would ring the lump with a dark fringe. Each frame's clear texels take the colour
// of the nearest texel the lump covers, so the lump's edge blends towards its own colour.
export function dust(): Image {
  const width = DUST_TILES.x * LUMP_TILE, height = DUST_TILES.y * LUMP_TILE
  const rgba = new Uint8Array(width * height * 4)
  for (let frame = 0; frame < DUST_FRAMES; frame++) {
    const left = (frame % DUST_TILES.x) * LUMP_TILE, top = Math.floor(frame / DUST_TILES.x) * LUMP_TILE
    // the tile's texels by (x, y) in it, coloured or not; and the coloured ones, nearest the lump first
    const coloured = new Uint8Array(LUMP_TILE * LUMP_TILE)
    const queue: number[] = []
    for (let y = 0; y < LUMP_TILE; y++) {
      for (let x = 0; x < LUMP_TILE; x++) {
        const texel = lumpTexel(x / LUMP_TILE, y / LUMP_TILE, frame)
        if (texel === undefined) continue
        rgba.set(texel, ((top + y) * width + left + x) * 4)
        coloured[y * LUMP_TILE + x] = 1
        queue.push(y * LUMP_TILE + x)
      }
    }
    for (let next = 0; next < queue.length; next++) {
      const x = queue[next] % LUMP_TILE, y = Math.floor(queue[next] / LUMP_TILE)
      const from = ((top + y) * width + left + x) * 4
      for (const [nx, ny] of [[x - 1, y], [x + 1, y], [x, y - 1], [x, y + 1]]) {
        if (nx < 0 || ny < 0 || nx >= LUMP_TILE || ny >= LUMP_TILE || coloured[ny * LUMP_TILE + nx]) continue
        rgba.set(rgba.subarray(from, from + 3), ((top + ny) * width + left + nx) * 4)
        coloured[ny * LUMP_TILE + nx] = 1
        queue.push(ny * LUMP_TILE + nx)
      }
    }
  }
  return { width, height, rgba }
}

// ---------------------------------------------------------------- the wind's streak

// The glider's wind: a particle turned along its travel, drawn as a thin white streak down the middle of its square,
// clear at its edges, fading in and out over a short way at each end and as opaque as its middle between them: a
// particle's square is as long as its streak, so a streak that shows over most of its length keeps the square small.
// Every texel is white, the clear ones too, so the filtered streak has no dark fringe. STREAK_WIDTH texels across the
// particle, STREAK_LENGTH along it.
export const STREAK_WIDTH = 256
export const STREAK_LENGTH = 512
// texels: the streak's half width
export const STREAK_HALF_WIDTH = 1.5
// its opacity in its middle
export const STREAK_OPACITY = 0.6
// of its length: each end's fade
export const STREAK_END = 0.1
// of its length: the streak at least half as opaque as its middle, from the middle of one end's fade to the other's
export const STREAK_SEEN_LENGTH = 1 - STREAK_END

// The streak's opacity at texel (x, y).
export function streakAlpha(x: number, y: number): number {
  const across = Math.abs(x + 0.5 - STREAK_WIDTH / 2) / STREAK_HALF_WIDTH
  const v = (y + 0.5) / STREAK_LENGTH
  const end = Math.min(Math.min(v, 1 - v) / STREAK_END, 1)
  return across >= 1 ? 0 : STREAK_OPACITY * (1 - across * across) ** 2 * end * end * (3 - 2 * end)
}

export function streak(): Image {
  const rgba = new Uint8Array(STREAK_WIDTH * STREAK_LENGTH * 4)
  for (let y = 0; y < STREAK_LENGTH; y++) {
    for (let x = 0; x < STREAK_WIDTH; x++) {
      rgba.set([255, 255, 255, Math.round(255 * streakAlpha(x, y))], (y * STREAK_WIDTH + x) * 4)
    }
  }
  return { width: STREAK_WIDTH, height: STREAK_LENGTH, rgba }
}

export const TEXTURES: Record<string, () => Image> = { 'dust.png': dust, 'streak.png': streak }

function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const out = Buffer.alloc(body.length + 8)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(crc32(body), body.length + 4)
  return out
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

// An 8-bit RGBA PNG, every row unfiltered.
export function encodePng({ width, height, rgba }: Image): Buffer {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, 6, 0, 0, 0], 8)
  const rows = Buffer.alloc(height * (width * 4 + 1))
  for (let y = 0; y < height; y++) rows.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1)
  return Buffer.concat([SIGNATURE, chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', new Uint8Array())])
}

// The first line of a Git LFS pointer file.
const LFS_POINTER = 'version https://git-lfs.github.com/spec/v1\n'

// Whether a file is a Git LFS pointer: what a checkout without the LFS objects has in place of a texture.
export function isLfsPointer(file: Buffer): boolean {
  return file.toString('latin1', 0, LFS_POINTER.length) === LFS_POINTER
}

// The image of a PNG that encodePng wrote; undefined for any other file.
export function decodePng(file: Buffer): Image | undefined {
  if (!file.subarray(0, 8).equals(SIGNATURE)) return undefined
  let width = 0, height = 0
  const data: Buffer[] = []
  for (let at = 8; at < file.length;) {
    const length = file.readUInt32BE(at)
    const type = file.toString('latin1', at + 4, at + 8)
    const body = file.subarray(at + 8, at + 8 + length)
    if (type === 'IHDR') {
      width = body.readUInt32BE(0)
      height = body.readUInt32BE(4)
      if (body[8] !== 8 || body[9] !== 6) return undefined
    } else if (type === 'IDAT') data.push(body)
    at += length + 12
  }
  const rows = inflateSync(Buffer.concat(data))
  const rgba = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    const at = y * (width * 4 + 1)
    if (rows[at] !== 0) return undefined
    rgba.set(rows.subarray(at + 1, at + 1 + width * 4), y * width * 4)
  }
  return { width, height, rgba }
}
