import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  decodePng, dust, DUST_FRAMES, DUST_TILES, encodePng, Image, isLfsPointer, LUMP_OPACITY, LUMP_TILE, LUMP_WIDTH, streak,
  STREAK_HALF_WIDTH, STREAK_LENGTH, STREAK_OPACITY, STREAK_SEEN_LENGTH, STREAK_WIDTH, TEXTURES,
} from '../tools/textures'

const texel = ({ width, rgba }: Image, x: number, y: number) => rgba.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)

// the dust's sheet, baked once for these tests
const sheet = dust()

// A frame's texels: its tile's.
function tile(f: number): Uint8Array[] {
  const left = (f % DUST_TILES.x) * LUMP_TILE, top = Math.floor(f / DUST_TILES.x) * LUMP_TILE
  return Array.from({ length: LUMP_TILE * LUMP_TILE }, (_, i) => texel(sheet, left + (i % LUMP_TILE), top + Math.floor(i / LUMP_TILE)))
}

// A frame's texels at least half as opaque as its most: how wide and tall they reach over the tile, and their mean
// colour, above and below the frame's middle.
function frame(f: number) {
  const texels = tile(f)
  const half = Math.max(...texels.map((t) => t[3])) / 2
  let [minX, maxX, minY, maxY] = [LUMP_TILE, -1, LUMP_TILE, -1]
  const sums = { upper: [0, 0, 0, 0], lower: [0, 0, 0, 0] }
  for (let y = 0; y < LUMP_TILE; y++) {
    for (let x = 0; x < LUMP_TILE; x++) {
      const [r, g, b, a] = texels[y * LUMP_TILE + x]
      if (a === 0 || a < half) continue
      ;[minX, maxX, minY, maxY] = [Math.min(minX, x), Math.max(maxX, x), Math.min(minY, y), Math.max(maxY, y)]
      const sum = y < LUMP_TILE / 2 ? sums.upper : sums.lower
      sum[0] += r; sum[1] += g; sum[2] += b; sum[3]++
    }
  }
  const mean = (s: number[]) => s.slice(0, 3).map((c) => c / s[3])
  return { width: (maxX - minX + 1) / LUMP_TILE, height: (maxY - minY + 1) / LUMP_TILE, upper: mean(sums.upper), lower: mean(sums.lower) }
}

test("the dust's sheet: a frame per tile, the lump grown at once, held, then melting away, LUMP_WIDTH at its widest", () => {
  assert.deepEqual([sheet.width, sheet.height], [DUST_TILES.x * LUMP_TILE, DUST_TILES.y * LUMP_TILE])
  // the frames the lump shows in
  const shown = Array.from({ length: DUST_FRAMES }, (_, f) => f).filter((f) => LUMP_OPACITY[f] > 0)
  const widths = shown.map((f) => frame(f).width)
  const widest = Math.max(...widths)
  assert.ok(Math.abs(widest - LUMP_WIDTH) <= 0.02, `${widest} of its tile at its widest`)
  assert.ok(widths[0] >= 0.75 * widest, `${widths[0]}: a lump from its first frame`)
  assert.ok(widths[widths.length - 1] <= 0.35 * widest, `${widths[widths.length - 1]}: all but gone in its last frame shown`)
  for (let i = 4; i < widths.length; i++) assert.ok(widths[i] < widths[i - 1], `shrinking at frame ${shown[i]}`)
  for (let f = 0; f < DUST_FRAMES; f++) {
    const texels = tile(f)
    for (const i of [0, LUMP_TILE - 1, LUMP_TILE * (LUMP_TILE - 1), LUMP_TILE * LUMP_TILE - 1]) {
      assert.equal(texels[i][3], 0, `clear in the corners of frame ${f}`)
    }
    assert.equal(Math.max(...texels.map((t) => t[3])), Math.round(255 * LUMP_OPACITY[f]), `frame ${f} as opaque as LUMP_OPACITY`)
  }
})

test("the dust's clear texels carry the lump's colour, so its filtered edge has no dark fringe", () => {
  const brightness = (t: Uint8Array) => (t[0] + t[1] + t[2]) / 3
  const frames = Array.from({ length: DUST_FRAMES }, (_, f) => tile(f))
  const darkest = Math.min(...frames.flatMap((texels) => texels.filter((t) => t[3] > 0).map(brightness)))
  frames.forEach((texels, f) => {
    const dark = texels.filter((t) => t[3] === 0 && brightness(t) < darkest).length
    assert.equal(dark, 0, `frame ${f}: clear texels darker than the lump's darkest, ${darkest}`)
  })
})

test("the wind's streak: white, thin down the middle of its square, most opaque at its middle and clear at its ends", () => {
  const image = streak()
  assert.deepEqual([image.width, image.height], [STREAK_WIDTH, STREAK_LENGTH])
  const alpha = (x: number, y: number) => texel(image, x, y)[3] / 255
  const middle = STREAK_WIDTH / 2
  assert.ok(Math.abs(alpha(middle, STREAK_LENGTH / 2) - STREAK_OPACITY * (1 - (0.5 / STREAK_HALF_WIDTH) ** 2) ** 2) < 0.01)
  const across = Array.from({ length: STREAK_WIDTH }, (_, x) => alpha(x, STREAK_LENGTH / 2)).filter((a) => a > 0).length
  assert.ok(across <= 2 * STREAK_HALF_WIDTH, `${across} texels across of ${STREAK_WIDTH}`)
  assert.ok(alpha(middle, 0) < 0.01 && alpha(middle, STREAK_LENGTH - 1) < 0.01, 'clear at its ends')
  for (let y = 1; y <= STREAK_LENGTH / 2; y++) assert.ok(alpha(middle, y) >= alpha(middle, y - 1), 'rising to its middle')
  // at least half as opaque as its middle over STREAK_SEEN_LENGTH of its length, which the tests read its length by
  const half = alpha(middle, STREAK_LENGTH / 2) / 2
  const seen = Array.from({ length: STREAK_LENGTH }, (_, y) => alpha(middle, y)).filter((a) => a >= half).length / STREAK_LENGTH
  assert.ok(Math.abs(seen - STREAK_SEEN_LENGTH) <= 0.01, `${seen} of its length half opaque`)
  for (let i = 0; i < image.width * image.height; i++) {
    assert.deepEqual([...image.rgba.subarray(4 * i, 4 * i + 3)], [255, 255, 255], 'white throughout, the clear texels too: no dark fringe')
  }
})

// A Git LFS pointer file, which a checkout without Git LFS has in place of a texture.
const POINTER = `version https://git-lfs.github.com/spec/v1\noid sha256:${'0'.repeat(64)}\nsize 703\n`

test('a Git LFS pointer is told apart from a texture and from any other file', () => {
  assert.equal(isLfsPointer(Buffer.from(POINTER)), true)
  assert.equal(isLfsPointer(encodePng(streak())), false)
  assert.equal(isLfsPointer(Buffer.from('not a texture')), false)
  assert.equal(isLfsPointer(Buffer.from(POINTER.replace('spec/v1', 'spec/v9'))), false)
})

// Git LFS keeps the textures; a checkout without them has pointer files. CI (GitHub Actions sets CI to true) fetches
// them before this check, so there a pointer fails it; elsewhere it is skipped, with this message.
function lfsPointer(name: string, ci: boolean): string {
  assert.ok(!ci, `${name} is a Git LFS pointer: CI fetches the textures from Git LFS before this check`)
  return `${name} is a Git LFS pointer`
}

// Checks each texture in `dir` against the one the tool bakes and returns the skip messages of the Git LFS pointers it
// found. Any file that is neither a Git LFS pointer nor the tool's PNG fails it.
function checkTextures(dir: string, ci: boolean, bake: Record<string, () => Image> = TEXTURES): string[] {
  const skipped: string[] = []
  for (const [name, draw] of Object.entries(bake)) {
    const bytes = readFileSync(join(dir, name))
    if (isLfsPointer(bytes)) {
      skipped.push(lfsPointer(name, ci))
      continue
    }
    const file = decodePng(bytes)
    assert.ok(file !== undefined, `${name} is not a PNG the tool writes`)
    assert.deepEqual(file, draw(), name)
  }
  return skipped
}

test('the textures in assets/textures are the ones tools/textures.ts bakes', (t) => {
  const skipped = checkTextures(join(process.cwd(), 'assets', 'textures'), process.env.CI === 'true', { ...TEXTURES, 'dust.png': () => sheet })
  if (skipped.length > 0) t.skip(skipped.join('; '))
})
