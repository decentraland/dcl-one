// The locomotion effects' textures, which `node tools/write-textures.ts` bakes to assets/textures. The tests check that
// the committed textures are these.
import { crc32, deflateSync, inflateSync } from 'node:zlib'
import type { Mesh } from './fbx'

export type Image = { width: number; height: number; rgba: Uint8Array }

// ---------------------------------------------------------------- the dust's lump

// The dust's and the air jump ring's particle: a lump of dust, a lit mesh (tools/dust-lump.fbx), baked into sprite
// sheets, one for each of DUST_SIDES sides it is seen from. A sheet is the lump over a particle's life, DUST_FRAMES
// frames in DUST_TILES columns and rows, each LUMP_TILE texels square, the first at the top left. The particle's colour
// multiplies it. The ring's lumps hold for longer before they melt, on sheets of their own.
export const DUST_TILES = { x: 4, y: 2 } as const
export const DUST_FRAMES = DUST_TILES.x * DUST_TILES.y
export const LUMP_TILE = 128
// The dust's lumps are all turned the same way, so a camera that goes round a puff sees a lump's other sides. A
// billboard shows the camera one picture from every side, so each sheet is the lump from one side, a quarter turn from
// the last, seen from a little above.
export const DUST_SIDES = 4
export const dustFile = (side: number) => `dust-${side}.png`

// Frame by frame: the lump's size in its tile and its opacity. A lump shows whole from the first frame a puff is seen
// and is gone a little before its particle's end, so the sheet's lump is grown at once, held, then shrinks while it is
// still opaque and fades in its last frames: at a frame rate too low to draw the last frame the lump still melts
// instead of vanishing.
export const LUMP_SIZE = [0.9, 1, 1, 0.9, 0.72, 0.5, 0.28, 0.1]
export const LUMP_OPACITY = [1, 1, 1, 1, 1, 0.9, 0.2, 0]
// The ring's lump: whole for most of its life, so the ring stays a ring of lumps as it widens, then quickly melting
// away, faint by its last frames as the dust's is. Sheets for RING_SIDES sides.
export const RING_SIZE = [0.9, 1, 1, 1, 1, 0.85, 0.3, 0.1]
export const RING_OPACITY = [1, 1, 1, 1, 1, 0.9, 0.2, 0]
export const RING_SIDES = 2
export const ringFile = (side: number) => `ring-${side}.png`
// a sheet's lump frame by frame: its size in its tile and its opacity
export type Melt = { size: readonly number[]; opacity: readonly number[] }
export const DUST_MELT: Melt = { size: LUMP_SIZE, opacity: LUMP_OPACITY }
export const RING_MELT: Melt = { size: RING_SIZE, opacity: RING_OPACITY }
// the lump's larger side, its width or its height, at its full size, over its tile's, from every side: each sheet is
// scaled to it, so its soft edge stays inside the tile
export const LUMP_EXTENT = 0.81

type V3 = [number, number, number]
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
const unit = (a: V3): V3 => {
  const l = Math.sqrt(dot(a, a))
  return [a[0] / l, a[1] / l, a[2] / l]
}
const clamp01 = (x: number) => Math.min(Math.max(x, 0), 1)
const mix = (a: number, b: number, t: number) => a + (b - a) * t
const mix3 = (a: V3, b: V3, t: number): V3 => [mix(a[0], b[0], t), mix(a[1], b[1], t), mix(a[2], b[2], t)]
const add3 = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
const scale3 = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k]
// from 0 at `a` to 1 at `b`, smoothly
const ramp = (a: number, b: number, x: number) => {
  const t = clamp01((x - a) / (b - a))
  return t * t * (3 - 2 * t)
}

// A side's view of a point or a normal of the mesh: x to the right, y up and z towards the viewer. The lump stands as
// its file stores it, y up, seen with its x turned over (the file's axes are left-handed). A side turns it about y a
// quarter turn for each side after the first, then tips its top towards the viewer, who looks a little down at it.
const TIP = unit([4, 1, 0])
function view(p: V3, side: number): V3 {
  let [x, y, z] = [-p[0], p[1], p[2]]
  for (let i = 0; i < side; i++) [x, z] = [z, -x]
  return [x, TIP[0] * y - TIP[1] * z, TIP[1] * y + TIP[0] * z]
}

// The light, in the view: a white lump, fully smooth and not metallic, lit by a sun from above, a little left and in
// front, by the sky above it, a blue grey, and by the ground below, a lilac; and reflecting the sky and the ground,
// most where it turns from the viewer, with a glint of the sun. Linear RGB.
const SUN_DIRECTION = unit([-0.3, 0.9, 0.3])
const SUN: V3 = [0.15, 0.16, 0.18]
const SKY: V3 = [0.23, 0.26, 0.48]
const GROUND: V3 = [0.39, 0.31, 0.58]
const SKY_SEEN: V3 = [1.2, 1.4, 2]
const GROUND_SEEN: V3 = [0.5, 0.38, 0.62]
// how much the lump reflects head on (a dielectric's), the glint's tightness (its power, 2 to this) and its strength
const REFLECTANCE = 0.04
const GLINT = 5, GLINT_STRENGTH = 1.2
// the light on the lump's body, its glint aside: the body sits at the brightness a lit lump of dust shows on screen,
// light grey, with only the glint near white
const BODY = 0.9

// The lump's linear colour where its surface, turned to `n` in the view, meets the viewer's ray.
function shade(n: V3): V3 {
  const ambient = mix3(GROUND, SKY, ramp(-1, 1, n[1]))
  const diffuse = add3(ambient, scale3(SUN, clamp01(dot(n, SUN_DIRECTION))))
  // Schlick's Fresnel, and the ray's reflection off the surface: the sky above its horizon, the ground below
  const away = 1 - clamp01(n[2])
  const f = REFLECTANCE + (1 - REFLECTANCE) * away * away * away * away * away
  const r: V3 = [2 * n[2] * n[0], 2 * n[2] * n[1], 2 * n[2] * n[2] - 1]
  const seen = mix3(GROUND_SEEN, SKY_SEEN, ramp(-0.08, 0.08, r[1]))
  let glint = clamp01(dot(r, SUN_DIRECTION))
  for (let i = 0; i < GLINT; i++) glint *= glint
  const body = add3(scale3(diffuse, 1 - f), scale3(seen, f))
  return add3(scale3(body, BODY), [glint, glint, glint].map((g) => g * GLINT_STRENGTH) as V3)
}

// sRGB from linear, with arithmetic and square roots only, so every machine bakes the same texels: x^(5/12) by
// Newton's steps on y^12 = x^5 from x^(7/16), the product of square roots nearest it, within 1/48 of a power of x of it
// (an eighth off at the curve's linear end), so the steps settle at every x.
export function srgb(x: number): number {
  if (x <= 0.0031308) return 12.92 * Math.max(x, 0)
  if (x >= 1) return 1
  const x5 = x * x * x * x * x
  const r2 = Math.sqrt(x), r4 = Math.sqrt(r2), r8 = Math.sqrt(r4), r16 = Math.sqrt(r8)
  let y = r4 * r8 * r16
  for (let i = 0; i < 8; i++) {
    const y11 = y * y * y * y * y * y * y * y * y * y * y
    y -= (y11 * y - x5) / (12 * y11)
  }
  return 1.055 * y - 0.055
}

// samples along a texel's side, and the soft edge: passes of a 1 4 6 4 1 blur over the texels of each frame
const SAMPLES = 3
// how far outside a triangle, in its corners' weights, a sample still falls in it
const EDGE = 1e-9
const FEATHER = 8

// A side's view of the mesh's vertices, and its scale and centre: its larger side LUMP_EXTENT of the tile at its full
// size, its box centred in the tile.
function placed(mesh: Mesh, side: number) {
  const points = mesh.vertices.map((p) => view(p, side))
  const xs = points.map((p) => p[0]), ys = points.map((p) => p[1])
  const [left, right, bottom, top] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)]
  return { points, scale: LUMP_EXTENT / Math.max(right - left, top - bottom), centre: [(left + right) / 2, (bottom + top) / 2] }
}

// A frame of a side, the lump `size` of its full size: its premultiplied linear colour and its coverage, per texel of
// its tile.
function lumpFrame(mesh: Mesh, side: number, size: number): Float64Array {
  const span = LUMP_TILE * SAMPLES
  const { points, scale, centre } = placed(mesh, side)
  const k = scale * size * span
  // the samples' screen: x to the right and y down from the tile's top left, z towards the viewer
  const screen = points.map((p): V3 => [span / 2 + (p[0] - centre[0]) * k, span / 2 - (p[1] - centre[1]) * k, p[2]])
  const depth = new Float64Array(span * span).fill(-Infinity)
  const normal = new Float64Array(span * span * 3)
  for (const { corners, normals } of mesh.triangles) {
    const [a, b, c] = corners.map((i) => screen[i])
    const ns = normals.map((n) => view(n, side))
    const area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
    if (area === 0) continue
    const x0 = Math.max(Math.floor(Math.min(a[0], b[0], c[0])), 0), x1 = Math.min(Math.ceil(Math.max(a[0], b[0], c[0])), span - 1)
    const y0 = Math.max(Math.floor(Math.min(a[1], b[1], c[1])), 0), y1 = Math.min(Math.ceil(Math.max(a[1], b[1], c[1])), span - 1)
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const px = x + 0.5, py = y + 0.5
        const wa = ((b[0] - px) * (c[1] - py) - (b[1] - py) * (c[0] - px)) / area
        const wb = ((c[0] - px) * (a[1] - py) - (c[1] - py) * (a[0] - px)) / area
        const wc = 1 - wa - wb
        // a sample on an edge two triangles share falls in both, so no crack shows between them
        if (wa < -EDGE || wb < -EDGE || wc < -EDGE) continue
        const z = wa * a[2] + wb * b[2] + wc * c[2]
        const i = y * span + x
        if (z <= depth[i]) continue
        depth[i] = z
        for (let j = 0; j < 3; j++) normal[3 * i + j] = wa * ns[0][j] + wb * ns[1][j] + wc * ns[2][j]
      }
    }
  }
  // a texel: the mean of its samples, each its colour where it meets the lump and clear where it does not, summed
  const texels = new Float64Array(LUMP_TILE * LUMP_TILE * 4)
  for (let i = 0; i < span * span; i++) {
    if (depth[i] === -Infinity) continue
    const colour = shade(unit([normal[3 * i], normal[3 * i + 1], normal[3 * i + 2]]))
    const x = Math.floor((i % span) / SAMPLES), y = Math.floor(Math.floor(i / span) / SAMPLES)
    const t = 4 * (y * LUMP_TILE + x)
    for (let j = 0; j < 3; j++) texels[t + j] += colour[j]
    texels[t + 3] += 1
  }
  // by the samples' count after their sum, so a texel the lump covers is exactly covered
  for (let i = 0; i < texels.length; i++) texels[i] /= SAMPLES * SAMPLES
  for (let pass = 0; pass < FEATHER; pass++) for (const step of [1, LUMP_TILE]) blur(texels, step)
  return texels
}

// A pass of 1 4 6 4 1 over a frame's texels, `step` apart (1 along its rows, LUMP_TILE down its columns), clear beyond
// its tile.
function blur(texels: Float64Array, step: number) {
  const from = texels.slice()
  const weights = [1, 4, 6, 4, 1]
  for (let y = 0; y < LUMP_TILE; y++) {
    for (let x = 0; x < LUMP_TILE; x++) {
      const at = step === 1 ? x : y
      for (let c = 0; c < 4; c++) {
        let sum = 0
        for (let j = -2; j <= 2; j++) {
          if (at + j >= 0 && at + j < LUMP_TILE) sum += weights[j + 2] * from[4 * (y * LUMP_TILE + x + j * step) + c]
        }
        texels[4 * (y * LUMP_TILE + x) + c] = sum / 16
      }
    }
  }
}

// A side's sheet, its lump melting by `melt`. The engine filters a texture's texels before it blends them by their
// opacity, so a clear texel's colour bleeds into its opaque neighbours': a black one would ring the lump with a dark
// fringe. Each frame's clear texels take the colour of the nearest texel the lump covers, so the lump's edge blends
// towards its own colour.
export function dust(mesh: Mesh, side: number, melt: Melt = DUST_MELT): Image {
  const width = DUST_TILES.x * LUMP_TILE, height = DUST_TILES.y * LUMP_TILE
  const rgba = new Uint8Array(width * height * 4)
  for (let frame = 0; frame < DUST_FRAMES; frame++) {
    const left = (frame % DUST_TILES.x) * LUMP_TILE, top = Math.floor(frame / DUST_TILES.x) * LUMP_TILE
    const texels = lumpFrame(mesh, side, melt.size[frame])
    // the tile's texels by (x, y) in it, coloured or not; and the coloured ones, nearest the lump first
    const coloured = new Uint8Array(LUMP_TILE * LUMP_TILE)
    const queue: number[] = []
    for (let i = 0; i < LUMP_TILE * LUMP_TILE; i++) {
      const coverage = texels[4 * i + 3]
      if (coverage === 0) continue
      // the blur leaves rounding errors far below a texel's step: a covered texel is opaque
      const opacity = Math.round(255 * melt.opacity[frame] * (coverage > 1 - 1e-6 ? 1 : coverage))
      const channel = (c: number) => Math.round(255 * srgb(texels[4 * i + c] / coverage))
      rgba.set([channel(0), channel(1), channel(2), opacity], ((top + Math.floor(i / LUMP_TILE)) * width + left + (i % LUMP_TILE)) * 4)
      coloured[i] = 1
      queue.push(i)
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
export const STREAK_OPACITY = 0.45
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

// The textures by file name, the dust's and the ring's baked from the lump's mesh.
export function textures(mesh: Mesh): Record<string, () => Image> {
  const sheets = Array.from({ length: DUST_SIDES }, (_, side) => [dustFile(side), () => dust(mesh, side)])
  const rings = Array.from({ length: RING_SIDES }, (_, side) => [ringFile(side), () => dust(mesh, side, RING_MELT)])
  return { ...Object.fromEntries(sheets), ...Object.fromEntries(rings), 'streak.png': streak }
}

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
