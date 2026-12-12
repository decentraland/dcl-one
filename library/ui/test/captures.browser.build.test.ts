// @vitest-environment node
// captures/capture.ts end to end: the production build of captures/entry.tsx, every view at both viewports, in Chrome.
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { capture, prepareOut } from '../captures/capture'
import { imageSize, parseCaptureArgs, VIEWPORTS, type CaptureManifest } from '../captures/options'
import { CAPTURE_VIEWS } from '../captures/views'
import { HARNESS_START_TIMEOUT } from './harness-timeout'

let scratch: string
beforeAll(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), 'captures-test-'))
})
afterAll(() => rm(scratch, { recursive: true, force: true }))

const quiet = () => undefined

describe('when every view is captured', () => {
  let out: string
  let manifest: CaptureManifest
  beforeAll(async () => {
    out = path.join(scratch, 'all')
    manifest = await capture({ ...parseCaptureArgs(['--scale', '1'], out) }, { log: quiet })
  }, HARNESS_START_TIMEOUT * 4)

  it('should draw each one at each viewport without an error, a failed request or an empty page', () => {
    expect(manifest.captures.map((entry) => `${entry.viewport} ${entry.id}`)).toEqual(
      VIEWPORTS.flatMap((viewport) => CAPTURE_VIEWS.map((view) => `${viewport.name} ${view.id}`))
    )
  })

  it('should write each file at the viewport size, and the manifest that names them', async () => {
    const written = JSON.parse(
      await readFile(path.join(out, 'manifest.json'), 'utf8')
    ) as CaptureManifest
    expect(written).toEqual(manifest)
    expect(written).toMatchObject({
      format: 'png',
      scale: 1,
      backdrop: null,
      dirty: expect.any(Boolean)
    })
    expect(written.commit).toMatch(/^[0-9a-f]{40}$/)
    expect(written.browser).toMatch(/Chrom/)
    for (const entry of manifest.captures) {
      const viewport = VIEWPORTS.find((candidate) => candidate.name === entry.viewport)!
      const bytes = await readFile(path.join(out, entry.file))
      expect(imageSize(bytes)).toEqual({ width: viewport.width, height: viewport.height })
      expect([entry.width, entry.height, entry.bytes]).toEqual([
        viewport.width,
        viewport.height,
        bytes.length
      ])
      expect(entry.sha256).toBe(createHash('sha256').update(bytes).digest('hex'))
      expect(entry.title).toBe(CAPTURE_VIEWS.find((view) => view.id === entry.id)!.title)
    }
  })
})

describe('when the same views are captured again', () => {
  // A spinner, a dialog's entrance and a picture: each must come out the same, or a comparison between commits
  // would report changes nobody made.
  const views = ['shop/ethereum/checking', 'shop/ethereum/complete']

  it(
    'should give the same pixels',
    async () => {
      const run = async (name: string) =>
        (
          await capture(parseCaptureArgs(['--views', views.join(',')], path.join(scratch, name)), {
            log: quiet
          })
        ).captures.map(
          (entry) => `${entry.viewport} ${entry.id} ${entry.width}x${entry.height} ${entry.sha256}`
        )
      const first = await run('first')
      expect(first).toHaveLength(views.length * VIEWPORTS.length)
      expect(await run('second')).toEqual(first)
    },
    HARNESS_START_TIMEOUT * 4
  )
})

describe('when the output folder is prepared', () => {
  it('should create a missing one', async () => {
    const out = path.join(scratch, 'new', 'nested')
    await prepareOut(out)
    expect((await stat(out)).isDirectory()).toBe(true)
  })

  it.each([
    ['finished', true],
    ['stopped halfway, without its manifest', false]
  ])('should empty one a run wrote and %s, leaving none of its images', async (name, finished) => {
    const out = path.join(scratch, `previous-${finished}`)
    await prepareOut(out)
    await mkdir(path.join(out, 'desktop'), { recursive: true })
    await writeFile(path.join(out, 'desktop', 'old.png'), 'x')
    if (finished)
      await writeFile(
        path.join(out, 'manifest.json'),
        JSON.stringify({ commit: 'abc', captures: [] })
      )
    await prepareOut(out)
    await expect(stat(path.join(out, 'desktop'))).rejects.toThrow()
    await expect(stat(path.join(out, 'manifest.json'))).rejects.toThrow()
  })

  it('should leave a folder it did not write untouched and refuse it, even with a manifest.json', async () => {
    const out = path.join(scratch, 'other')
    await mkdir(out, { recursive: true })
    await writeFile(path.join(out, 'keep.txt'), 'mine')
    await writeFile(
      path.join(out, 'manifest.json'),
      JSON.stringify({ commit: 'abc', captures: [] })
    )
    await expect(prepareOut(out)).rejects.toThrow('the capture tool did not write it')
    expect(await readFile(path.join(out, 'keep.txt'), 'utf8')).toBe('mine')
  })
})

describe('when a view breaks a rule', () => {
  const run = (view: string) =>
    capture(
      parseCaptureArgs(
        ['--scale', '1', '--viewports', 'desktop', '--views', view],
        path.join(scratch, 'failing')
      ),
      {
        log: quiet,
        entry: 'test/consumer/captures-cases.tsx'
      }
    )

  it(
    'should capture a view that shows its texts, and one that shows them only after drawing',
    async () => {
      const manifest = await run('test/captures/fine,test/captures/later')
      expect(manifest.captures.map((entry) => entry.id)).toEqual([
        'test/captures/fine',
        'test/captures/later'
      ])
    },
    HARNESS_START_TIMEOUT * 2
  )

  it(
    'should capture an animation that ends as it ends, not part of the way',
    async () => {
      const manifest = await run('test/captures/fades-in,test/captures/still')
      const [faded, still] = manifest.captures
      expect(faded!.sha256).toBe(still!.sha256)
    },
    HARNESS_START_TIMEOUT * 2
  )

  it.each([
    [
      'shows another state',
      'test/captures/wrong-state',
      'desktop test/captures/wrong-state:\ndoes not show "Purchase complete!"'
    ],
    [
      'names a picture the page does not have',
      'test/captures/missing-picture',
      'not found: /assets/no-such-picture.webp'
    ],
    [
      'throws while drawing',
      'test/captures/throws',
      'desktop test/captures/throws: Error: The view could not draw'
    ]
  ])(
    'should refuse one that %s, naming it, and write no manifest',
    async (_, view, message) => {
      await expect(run(view)).rejects.toThrow(message)
      await expect(stat(path.join(scratch, 'failing', 'manifest.json'))).rejects.toThrow()
    },
    HARNESS_START_TIMEOUT * 2
  )
})
