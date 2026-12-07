// The locomotion effects' textures, which `node tools/write-textures.ts` bakes to assets/textures. The tests check that
// the committed textures are these.
import { crc32, deflateSync, inflateSync } from 'node:zlib'

export type Image = { width: number; height: number; rgba: Uint8Array }

// ---------------------------------------------------------------- the dust's lump

// The dust's and the air jump ring's particle: a sprite sheet of one lump of dust over a particle's life, DUST_FRAMES
// frames in DUST_TILES columns and rows, each LUMP_TILE texels square, the first at the top left. The lump is lit: from
// above and in front, a lilac grey underside, a highlight and a bumpy surface. The particle's colour multiplies it.
export const DUST_TILES = { x: 4, y: 2 } as const
export const DUST_FRAMES = DUST_TILES.x * DUST_TILES.y
export const LUMP_TILE = 128

// Frame by frame: the lump's size in its tile, grown at once, held, then melting away; its opacity, held until it
// melts; and a little squash and lean, so it tumbles as it goes. By its last two frames the lump is all but gone, so
// that at a frame rate too low to draw the last frame the lump still melts instead of vanishing.
export const LUMP_SIZE = [0.82, 0.97, 1, 1, 0.9, 0.62, 0.3, 0.1]
export const LUMP_OPACITY = [1, 1, 1, 1, 1, 0.55, 0.15, 0]
// the lump's width, half opaque, at its full size, over its tile's
export const LUMP_WIDTH = 0.85
const SQUASH = [1, 1.05, 0.97, 1.03, 0.98, 1.02, 0.97, 1]
const LEAN = [0, 0.04, 0.07, 0.05, 0.02, -0.02, -0.04, -0.05]

type V3 = [number, number, number]
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const unit = (a: V3): V3 => {
  const l = Math.sqrt(dot(a, a))
  return [a[0] / l, a[1] / l, a[2] / l]
}
const clamp01 = (x: number) => Math.min(Math.max(x, 0), 1)
const smooth = (t: number) => t * t * (3 - 2 * t)
const mix = (a: number, b: number, t: number) => a + (b - a) * t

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

// The lump's distance at `p`, in a frame's units (its tile from -1 to 1, y up, z towards the viewer): a wide base with
// a crown and a shoulder, flat underneath, bumpy all over.
function lumpDistance(p: V3, frame: number): number {
  const size = LUMP_SIZE[frame]
  const q: V3 = [(p[0] - LEAN[frame] * (p[1] + 0.5)) / size, (p[1] / size) * SQUASH[frame], p[2] / size]
  let d = ellipsoid(q, [0, -0.3, 0], [0.82, 0.5, 0.72])
  d = blend(d, sphere(q, [0.12, 0.12, 0.05], 0.46), 0.3)
  d = blend(d, sphere(q, [-0.42, -0.22, 0.15], 0.36), 0.2)
  d = Math.max(d, -(q[1] + 0.68))
  const bumps = 0.04 * noise(q[0] * 2.5 + 11, q[1] * 2.5, q[2] * 2.5) + 0.01 * noise(q[0] * 6, q[1] * 6 + 5, q[2] * 6)
  return (d + bumps) * size
}

// The light: from above, a little left and in front. White in the light, lilac grey in shade.
const LIGHT = unit([-0.45, 0.8, 0.5])
const HALF = unit([LIGHT[0], LIGHT[1], LIGHT[2] + 1])
const SKY: V3 = [0.96, 0.97, 1]
const SHADE: V3 = [0.7, 0.7, 0.82]

// The lump's sRGB colour where a ray from the viewer through the frame's point (x, y) meets it, or undefined where the
// ray misses it.
function lumpColour(x: number, y: number, frame: number): V3 | undefined {
  // the lump lies within its tile's circle
  if (x * x + y * y > 1) return undefined
  let z = 1.2
  let d = 1
  for (let i = 0; i < 48 && z > -1.2 && d >= 0.002; i++) {
    d = lumpDistance([x, y, z], frame)
    if (d >= 0.002) z -= d * 0.8
  }
  if (d >= 0.002) return undefined
  const e = 0.004
  const n = unit([
    lumpDistance([x + e, y, z], frame) - lumpDistance([x - e, y, z], frame),
    lumpDistance([x, y + e, z], frame) - lumpDistance([x, y - e, z], frame),
    lumpDistance([x, y, z + e], frame) - lumpDistance([x, y, z - e], frame),
  ])
  const diffuse = clamp01((dot(n, LIGHT) + 0.25) / 1.25)
  const up = 0.5 + 0.5 * n[1]
  let gloss = clamp01(dot(n, HALF))
  for (let i = 0; i < 6; i++) gloss *= gloss
  const rim = (1 - clamp01(n[2])) ** 2
  const lit = (c: number) => clamp01(mix(SHADE[c], SKY[c], up) * (0.58 + 0.5 * diffuse) + 0.4 * gloss - 0.12 * rim)
  return [lit(0), lit(1), lit(2)]
}

// A texel of a frame, (u, v) from 0 to 1 across its tile from its top left: the mean colour of 3 by 3 rays through it,
// as opaque as the share of them that meet the lump; undefined where none does.
function lumpTexel(u: number, v: number, frame: number): [number, number, number, number] | undefined {
  const sum: V3 = [0, 0, 0]
  let hits = 0
  const n = 3
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const colour = lumpColour(2 * (u + (i + 0.5) / n / LUMP_TILE) - 1, 1 - 2 * (v + (j + 0.5) / n / LUMP_TILE), frame)
      if (colour === undefined) continue
      hits++
      for (let c = 0; c < 3; c++) sum[c] += colour[c]
    }
  }
  if (hits === 0) return undefined
  const channel = (c: number) => Math.round((255 * sum[c]) / hits)
  return [channel(0), channel(1), channel(2), Math.round((255 * LUMP_OPACITY[frame] * hits) / (n * n))]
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
// clear at its ends and edges. Every texel is white, the clear ones too, so the filtered streak has no dark fringe. STREAK_WIDTH texels across the particle, STREAK_LENGTH along it.
export const STREAK_WIDTH = 256
export const STREAK_LENGTH = 512
// texels: the streak's half width
export const STREAK_HALF_WIDTH = 1.5
// its opacity in its middle
export const STREAK_OPACITY = 0.6

// The streak's opacity at texel (x, y).
export function streakAlpha(x: number, y: number): number {
  const across = Math.abs(x + 0.5 - STREAK_WIDTH / 2) / STREAK_HALF_WIDTH
  const v = (y + 0.5) / STREAK_LENGTH
  return across >= 1 ? 0 : STREAK_OPACITY * (1 - across * across) ** 2 * 4 * v * (1 - v)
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
