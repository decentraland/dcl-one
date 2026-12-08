import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { type Mesh, readMesh } from '../tools/fbx'
import {
  decodePng, dust, DUST_FRAMES, DUST_SIDES, DUST_TILES, dustFile, encodePng, Image, isLfsPointer, LUMP_EXTENT,
  LUMP_OPACITY, LUMP_SIZE, LUMP_TILE, RING_SIDES, ringFile, srgb, streak, STREAK_HALF_WIDTH, STREAK_LENGTH, STREAK_OPACITY, STREAK_SEEN_LENGTH,
  STREAK_WIDTH, textures,
} from '../tools/textures'

const texel = ({ width, rgba }: Image, x: number, y: number) => rgba.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)

// Git LFS keeps the textures and the lump's mesh; a checkout without them has pointer files. CI (GitHub Actions sets CI
// to true) fetches them before these checks, so there a pointer fails them; elsewhere they are skipped, with this
// message.
const CI = process.env.CI === 'true'
function lfsPointer(name: string, ci: boolean): string {
  assert.ok(!ci, `${name} is a Git LFS pointer: CI fetches it from Git LFS before this check`)
  return `${name} is a Git LFS pointer`
}

// The reference client's lump, from its mesh's file; undefined in a checkout without Git LFS, where `noMesh` says so.
const meshFile = readFileSync(join(process.cwd(), 'tools', 'dust-lump.fbx'))
const noMesh = isLfsPointer(meshFile) ? lfsPointer('tools/dust-lump.fbx', CI) : undefined
const mesh: Mesh | undefined = noMesh === undefined ? readMesh(meshFile) : undefined
// the dust's sheets, baked once for these tests, a side each
const sheets = mesh === undefined ? [] : Array.from({ length: DUST_SIDES }, (_, side) => dust(mesh, side))

// A frame's texels in a sheet: its tile's.
function tile(sheet: Image, f: number): Uint8Array[] {
  const left = (f % DUST_TILES.x) * LUMP_TILE, top = Math.floor(f / DUST_TILES.x) * LUMP_TILE
  return Array.from({ length: LUMP_TILE * LUMP_TILE }, (_, i) => texel(sheet, left + (i % LUMP_TILE), top + Math.floor(i / LUMP_TILE)))
}

// A frame's texels at least half as opaque as its most: which they are, how wide and tall they reach over the tile,
// and their mean colour above and below their middle.
function frame(sheet: Image, f: number) {
  const texels = tile(sheet, f)
  const half = Math.max(...texels.map((t) => t[3])) / 2
  const covered = texels.map((t) => t[3] > 0 && t[3] >= half)
  let [minX, maxX, minY, maxY] = [LUMP_TILE, -1, LUMP_TILE, -1]
  covered.forEach((on, i) => {
    if (!on) return
    const x = i % LUMP_TILE, y = Math.floor(i / LUMP_TILE)
    ;[minX, maxX, minY, maxY] = [Math.min(minX, x), Math.max(maxX, x), Math.min(minY, y), Math.max(maxY, y)]
  })
  const sums = { upper: [0, 0, 0, 0], lower: [0, 0, 0, 0] }
  covered.forEach((on, i) => {
    if (!on) return
    const sum = Math.floor(i / LUMP_TILE) < (minY + maxY) / 2 ? sums.upper : sums.lower
    for (let c = 0; c < 3; c++) sum[c] += texels[i][c]
    sum[3]++
  })
  const mean = (s: number[]) => s.slice(0, 3).map((c) => c / s[3])
  return {
    covered, width: (maxX - minX + 1) / LUMP_TILE, height: (maxY - minY + 1) / LUMP_TILE,
    upper: mean(sums.upper), lower: mean(sums.lower),
  }
}

test('the bake turns linear light into sRGB as the standard curve does, at every level from the darkest', () => {
  const curve = (x: number) => (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055)
  for (let i = 0; i <= 4000; i++) {
    const x = (i / 4000) ** 3
    assert.ok(Math.abs(srgb(x) - curve(x)) < 1e-6, `linear ${x}: ${srgb(x)} vs ${curve(x)}`)
  }
  assert.equal(srgb(-0.5), 0)
  assert.equal(srgb(2), 1)
})

test("the reference's lump mesh reads as its file stores it: 136 vertices, 268 triangles, a unit normal at each corner", (t) => {
  if (mesh === undefined) return t.skip(noMesh)
  assert.equal(mesh.vertices.length, 136)
  assert.equal(mesh.triangles.length, 268)
  for (const { corners, normals } of mesh.triangles) {
    for (const i of corners) assert.ok(i >= 0 && i < mesh.vertices.length)
    for (const n of normals) assert.ok(Math.abs(Math.hypot(...n) - 1) < 1e-3, `a normal of length ${Math.hypot(...n)}`)
  }
  assert.throws(() => readMesh(Buffer.from('not an FBX file, not at all')), /not a binary FBX file/)
})

test("the dust's sheets: a frame per tile, the lump grown at once, held, then melting away, LUMP_EXTENT at its largest, clear at the tile's edges", (t) => {
  if (mesh === undefined) return t.skip(noMesh)
  sheets.forEach((sheet, side) => {
    assert.deepEqual([sheet.width, sheet.height], [DUST_TILES.x * LUMP_TILE, DUST_TILES.y * LUMP_TILE])
    for (let f = 0; f < DUST_FRAMES; f++) {
      const texels = tile(sheet, f)
      const opaque = Math.max(...texels.map((t) => t[3]))
      assert.ok(opaque <= Math.round(255 * LUMP_OPACITY[f]), `side ${side}, frame ${f}: no more opaque than LUMP_OPACITY`)
      // a lump much wider than its soft edge is as opaque as LUMP_OPACITY in its middle
      if (LUMP_SIZE[f] >= 0.2) assert.equal(opaque, Math.round(255 * LUMP_OPACITY[f]), `side ${side}, frame ${f}`)
      // its soft edge fades out inside the tile: every texel of the tile's outer rows and columns is clear
      for (let k = 0; k < LUMP_TILE; k++) {
        for (const i of [k, LUMP_TILE * (LUMP_TILE - 1) + k, LUMP_TILE * k, LUMP_TILE * k + LUMP_TILE - 1]) {
          assert.equal(texels[i][3], 0, `side ${side}, frame ${f}: texel ${i % LUMP_TILE}, ${Math.floor(i / LUMP_TILE)} on the tile's edge is clear`)
        }
      }
      if (opaque === 0) continue
      const { width, height } = frame(sheet, f)
      // its larger side to the texel its half-opaque edge falls in
      const extent = Math.max(width, height)
      assert.ok(Math.abs(extent - LUMP_SIZE[f] * LUMP_EXTENT) <= 1.5 / LUMP_TILE, `side ${side}, frame ${f}: ${width} of its tile wide, ${height} tall`)
    }
  })
})

test("the dust's sheets show the lump from its sides: each its own outline, lighter above, pale blue grey over a lilac underside", (t) => {
  if (mesh === undefined) return t.skip(noMesh)
  const full = sheets.map((sheet) => frame(sheet, LUMP_SIZE.indexOf(1)))
  for (let a = 0; a < full.length; a++) {
    for (let b = a + 1; b < full.length; b++) {
      const both = full[a].covered.filter((on, i) => on && full[b].covered[i]).length
      const either = full[a].covered.filter((on, i) => on || full[b].covered[i]).length
      assert.ok(both / either < 0.95, `sides ${a} and ${b}: ${(both / either).toFixed(3)} of their outlines shared`)
    }
  }
  const brightness = (c: number[]) => (c[0] + c[1] + c[2]) / 3
  full.forEach(({ upper, lower }, side) => {
    assert.ok(brightness(upper) > brightness(lower), `side ${side}: lighter above, ${upper} over ${lower}`)
    assert.ok(upper[2] > upper[0] && lower[2] > lower[0], `side ${side}: more blue than red, above and below`)
    assert.ok(lower[0] > lower[1] && lower[0] - lower[1] > upper[0] - upper[1], `side ${side}: a lilac underside, ${lower} under ${upper}`)
  })
})

test("the dust's clear texels carry the lump's colour, so its filtered edge has no dark fringe", (t) => {
  if (mesh === undefined) return t.skip(noMesh)
  const brightness = (t: Uint8Array) => (t[0] + t[1] + t[2]) / 3
  sheets.forEach((sheet, side) => {
    const frames = Array.from({ length: DUST_FRAMES }, (_, f) => tile(sheet, f))
    const darkest = Math.min(...frames.flatMap((texels) => texels.filter((t) => t[3] > 0).map(brightness)))
    frames.forEach((texels, f) => {
      const dark = texels.filter((t) => t[3] === 0 && brightness(t) < darkest).length
      assert.equal(dark, 0, `side ${side}, frame ${f}: clear texels darker than the lump's darkest, ${darkest}`)
    })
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

// Checks each texture in `dir` against the one the tool bakes and returns the skip messages of the Git LFS pointers it
// found. Any file that is neither a Git LFS pointer nor the tool's PNG fails it.
function checkTextures(dir: string, ci: boolean, bake: Record<string, () => Image>): string[] {
  const skipped: string[] = []
  for (const [name, draw] of Object.entries(bake)) {
    const bytes = readFileSync(join(dir, name))
    if (isLfsPointer(bytes)) {
      skipped.push(lfsPointer(name, ci))
      continue
    }
    const file = decodePng(bytes)
    assert.ok(file !== undefined, `${name} is not a PNG the tool writes`)
    // the first texel that differs, if any: a diff of every texel would take minutes to print
    const baked = draw()
    assert.deepEqual([file.width, file.height], [baked.width, baked.height], `${name}: its size`)
    const at = file.rgba.findIndex((v, i) => v !== baked.rgba[i])
    assert.equal(at, -1, `${name}: texel ${Math.floor(at / 4)} is ${file.rgba.subarray(at - (at % 4), at - (at % 4) + 4)}, the tool's ${baked.rgba.subarray(at - (at % 4), at - (at % 4) + 4)}`)
  }
  return skipped
}

test("the textures in assets/textures are the ones tools/textures.ts bakes, the dust's from the lump's mesh", (t) => {
  // without the mesh, the textures that need none
  const bake = mesh === undefined ? { 'streak.png': streak }
    : { ...textures(mesh), ...Object.fromEntries(sheets.map((sheet, side) => [dustFile(side), () => sheet])) }
  const dir = join(process.cwd(), 'assets', 'textures')
  const names = [
    ...Array.from({ length: DUST_SIDES }, (_, side) => dustFile(side)), ...Array.from({ length: RING_SIDES }, (_, side) => ringFile(side)),
    'streak.png',
  ].sort()
  assert.deepEqual(readdirSync(dir).sort(), names, 'no texture but the ones the tool bakes')
  const skipped = [...(noMesh === undefined ? [] : [noMesh]), ...checkTextures(dir, CI, bake)]
  if (skipped.length > 0) t.skip(skipped.join('; '))
})
