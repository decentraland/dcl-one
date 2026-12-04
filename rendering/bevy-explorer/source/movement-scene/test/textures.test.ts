import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { alphaTextureAlpha, alphaTextureGrey, decodePng, encodePng, Image, isLfsPointer, lump, lumpAlpha, ribbon, TEXTURES } from '../tools/textures'

const texel = ({ width, rgba }: Image, x: number, y: number) => rgba.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)

test('a grey alpha texel reads as its alpha in the engine, which loads it as sRGB and takes its linear length', () => {
  // 0.5 is a linear grey of 0.289 on each channel: 146 in sRGB, not 74
  assert.equal(alphaTextureGrey(0.5), 146)
  assert.ok(Math.abs(alphaTextureAlpha(146) - 0.5) < 0.01)
  for (let alpha = 0; alpha <= 1; alpha += 0.05) {
    assert.ok(Math.abs(alphaTextureAlpha(alphaTextureGrey(alpha)) - alpha) < 0.01, `${alpha}`)
  }
})

test("the ribbon's alpha texture reads 0.5 in its middle and fades to 0 at its ends and edges", () => {
  const image = ribbon()
  const alpha = (x: number, y: number) => alphaTextureAlpha(texel(image, x, y)[0])
  const middle = image.width / 2
  assert.ok(Math.abs(alpha(middle, middle) - 0.5) < 0.01, `${alpha(middle, middle)} in its middle`)
  for (const [x, y] of [[0, middle], [image.width - 1, middle], [middle, 0], [middle, image.height - 1]]) {
    assert.ok(alpha(x, y) < 0.03, `${alpha(x, y)} at ${x}, ${y}`)
  }
  for (let x = 1; x <= middle; x++) assert.ok(alpha(x, middle) >= alpha(x - 1, middle), 'rising to its middle')
  const [r, g, b, a] = texel(image, middle, middle)
  assert.deepEqual([g, b, a], [r, r, 255], 'opaque grey')
})

test('the lump is white, a solid core half its size, half opaque across three quarters of it and clear at its edge', () => {
  const image = lump()
  const middle = image.width / 2
  const alpha = (x: number) => texel(image, x, middle)[3]
  assert.deepEqual([...texel(image, middle, middle)], [255, 255, 255, 255])
  for (let x = middle; x < middle + image.width / 4; x++) assert.equal(alpha(x), 255, `${x}`)
  assert.ok(alpha(image.width - 1) <= 5 && alpha(0) <= 5, 'clear at its edge')
  assert.equal(texel(image, 0, 0)[3], 0, 'clear in its corner')
  assert.equal(lumpAlpha(0.75), 0.5, 'half opaque at three quarters of its size')
})

// A Git LFS pointer file, which a checkout without Git LFS has in place of a texture.
const POINTER = `version https://git-lfs.github.com/spec/v1\noid sha256:${'0'.repeat(64)}\nsize 703\n`

test('a Git LFS pointer is told apart from a texture and from any other file', () => {
  assert.equal(isLfsPointer(Buffer.from(POINTER)), true)
  assert.equal(isLfsPointer(encodePng(lump())), false)
  assert.equal(isLfsPointer(Buffer.from('not a texture')), false)
  assert.equal(isLfsPointer(Buffer.from(POINTER.replace('spec/v1', 'spec/v9'))), false)
})

// Git LFS keeps the textures; a checkout without them has pointer files. CI (GitHub Actions sets CI to true) fetches
// them before this check, so there a pointer fails it; elsewhere it is skipped, with this message.
function lfsPointer(name: string, ci: boolean): string {
  assert.ok(!ci, `${name} is a Git LFS pointer: CI fetches the textures from Git LFS before this check`)
  return `${name} is a Git LFS pointer`
}

// Checks each texture in `dir` against the one the tool draws and returns the skip messages of the Git LFS pointers it
// found. Any file that is neither a Git LFS pointer nor the tool's PNG fails it.
function checkTextures(dir: string, ci: boolean): string[] {
  const skipped: string[] = []
  for (const [name, draw] of Object.entries(TEXTURES)) {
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

test("the check fails on a Git LFS pointer in CI, skips it elsewhere and passes the tool's textures", () => {
  const dir = mkdtempSync(join(tmpdir(), 'movement-scene-textures-'))
  try {
    const names = Object.keys(TEXTURES)
    for (const [name, draw] of Object.entries(TEXTURES)) writeFileSync(join(dir, name), encodePng(draw()))
    assert.deepEqual(checkTextures(dir, true), [], "the tool's textures pass in CI")
    writeFileSync(join(dir, names[0]), POINTER)
    assert.throws(() => checkTextures(dir, true), /is a Git LFS pointer: CI fetches/)
    assert.deepEqual(checkTextures(dir, false), [`${names[0]} is a Git LFS pointer`])
    writeFileSync(join(dir, names[0]), 'not a texture')
    assert.throws(() => checkTextures(dir, false), /is not a PNG the tool writes/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the textures in assets/textures are the ones tools/textures.ts draws', (t) => {
  const skipped = checkTextures(join(process.cwd(), 'assets', 'textures'), process.env.CI === 'true')
  if (skipped.length > 0) t.skip(skipped.join('; '))
})
