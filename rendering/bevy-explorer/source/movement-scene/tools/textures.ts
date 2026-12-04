// The locomotion effects' textures the scene draws itself, which `node tools/write-textures.ts` writes to
// assets/textures. The tests check what each texel reads as in the engine.
import { crc32, deflateSync, inflateSync } from 'node:zlib'

const SIZE = 32

// An sRGB channel (0 to 1) as linear light, and back.
export const srgbToLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
export const linearToSrgb = (c: number) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055)

// The alpha the engine reads from a grey texel of an unlit material's alpha texture: it loads the texture as sRGB and
// takes the length of the texel's linear colour.
export function alphaTextureAlpha(grey: number): number {
  return Math.min(1, Math.sqrt(3) * srgbToLinear(grey / 255))
}

// The grey texel the engine reads as `alpha` in an alpha texture.
export function alphaTextureGrey(alpha: number): number {
  return Math.round(255 * linearToSrgb(alpha / Math.sqrt(3)))
}

// The ribbon's alpha at (u, v), 0 to 1 across the texture: 0 at its ends and edges, 0.5 in its middle.
export function ribbonAlpha(u: number, v: number): number {
  return 0.5 * Math.sin(Math.PI * u) * Math.sin(Math.PI * v)
}

// A lump's alpha at `r`, its distance from the middle over the half-size: a solid core half its size and a soft edge,
// still half opaque across three quarters of it.
export function lumpAlpha(r: number): number {
  const t = Math.min(Math.max((1 - r) / 0.5, 0), 1)
  return t * t * (3 - 2 * t)
}

export type Image = { width: number; height: number; rgba: Uint8Array }

// A square texture whose texel (x, y) is `texel` at its centre, (u, v) from 0 to 1.
function draw(texel: (u: number, v: number) => [number, number, number, number]): Image {
  const rgba = new Uint8Array(SIZE * SIZE * 4)
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) rgba.set(texel((x + 0.5) / SIZE, (y + 0.5) / SIZE), (y * SIZE + x) * 4)
  }
  return { width: SIZE, height: SIZE, rgba }
}

// The ribbon's alpha texture: opaque grey texels the engine reads as ribbonAlpha.
export const ribbon = (): Image => draw((u, v) => {
  const grey = alphaTextureGrey(ribbonAlpha(u, v))
  return [grey, grey, grey, 255]
})

// The dust's and the air jump ring's particle: a white lump whose alpha channel is lumpAlpha.
export const lump = (): Image => draw((u, v) => [255, 255, 255, Math.round(255 * lumpAlpha(2 * Math.hypot(u - 0.5, v - 0.5)))])

export const TEXTURES: Record<string, () => Image> = { 'ribbon.png': ribbon, 'lump.png': lump }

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
