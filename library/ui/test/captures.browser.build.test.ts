// @vitest-environment node
// captures/capture.ts end to end: the production build of captures/entry.tsx, every view at both viewports, in Chrome.
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { capture, prepareOut } from '../captures/capture'
import {
  imageSize,
  missingTexts,
  parseCaptureArgs,
  VIEWPORTS,
  type CaptureManifest
} from '../captures/options'
import { CAPTURE_VIEWS } from '../captures/views'
import { HARNESS_START_TIMEOUT } from './harness-timeout'
import { productionBrowser } from './production-browser.helpers'

const page = productionBrowser('captures/entry.tsx')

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
    const release = await prepareOut(out)
    expect((await stat(out)).isDirectory()).toBe(true)
    await release()
  })

  it.each([
    ['finished', true],
    ['failed halfway, without its manifest', false]
  ])('should empty one a run wrote and %s, leaving none of its images', async (name, finished) => {
    const out = path.join(scratch, `previous-${finished}`)
    const first = await prepareOut(out)
    await mkdir(path.join(out, 'desktop'), { recursive: true })
    await writeFile(path.join(out, 'desktop', 'old.png'), 'x')
    if (finished)
      await writeFile(
        path.join(out, 'manifest.json'),
        JSON.stringify({ commit: 'abc', captures: [] })
      )
    await first()
    const release = await prepareOut(out)
    await expect(stat(path.join(out, 'desktop'))).rejects.toThrow()
    await expect(stat(path.join(out, 'manifest.json'))).rejects.toThrow()
    await release()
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

describe('when each view is drawn', () => {
  it("should show only its own state: no view's page holds every text of another's", async () => {
    await page.session.navigate(page.origin)
    const texts = new Map<string, string>()
    for (const view of CAPTURE_VIEWS)
      texts.set(
        view.id,
        await page.evaluate<string>(
          `window.captureDraw(${JSON.stringify(view.id)}).then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(document.body.innerText)))))`
        )
      )
    const collisions = CAPTURE_VIEWS.flatMap((expected) =>
      CAPTURE_VIEWS.filter(
        (drawn) => drawn !== expected && !missingTexts(texts.get(drawn.id)!, expected.shows).length
      ).map((drawn) => `${drawn.id} passes for ${expected.id}`)
    )
    expect(collisions).toEqual([])
    for (const view of CAPTURE_VIEWS)
      expect(missingTexts(texts.get(view.id)!, view.shows)).toEqual([])
  })

  it(
    'should refuse the fee going up after the authorization under the id of the one before it',
    async () => {
      await expect(
        capture(
          parseCaptureArgs(
            [
              '--scale',
              '1',
              '--viewports',
              'desktop',
              '--views',
              'test/captures/fee-moved-drawn-after-approval'
            ],
            path.join(scratch, 'swapped')
          ),
          { log: quiet, entry: 'test/consumer/captures-cases.tsx' }
        )
      ).rejects.toThrow('does not show "Nothing was sent and nothing was charged."')
    },
    HARNESS_START_TIMEOUT * 2
  )
})

describe('when two runs write the same folder', () => {
  it(
    'should let one write it, refuse the other, and leave a manifest that matches the files on disk',
    async () => {
      const out = path.join(scratch, 'shared')
      let first!: () => void
      const held = new Promise<void>((resolve) => (first = resolve))
      let go!: () => void
      const resume = new Promise<void>((resolve) => (go = resolve))
      const writer = capture(parseCaptureArgs(['--scale', '1'], out), {
        log: quiet,
        onCapture: async () => {
          first()
          await resume
        }
      })
      // Until its first image; a writer that fails before it ends the wait too.
      await Promise.race([held, writer])
      let second: unknown
      try {
        second = await capture(
          parseCaptureArgs(
            ['--scale', '1', '--viewports', 'mobile', '--views', 'shop/ethereum/complete'],
            out
          ),
          { log: quiet }
        ).then(
          () => 'captured',
          (error: unknown) => error
        )
      } finally {
        // Always let the first finish, so a failed expectation leaves no run (and no browser) behind.
        go()
      }
      const manifest = await writer
      expect(second).toBeInstanceOf(Error)
      expect((second as Error).message).toContain(
        `Another capture run (process ${process.pid}) is writing ${out}`
      )
      const written = JSON.parse(
        await readFile(path.join(out, 'manifest.json'), 'utf8')
      ) as CaptureManifest
      expect(written).toEqual(manifest)
      expect(manifest.captures).toHaveLength(CAPTURE_VIEWS.length * VIEWPORTS.length)
      for (const entry of manifest.captures)
        expect(
          createHash('sha256')
            .update(await readFile(path.join(out, entry.file)))
            .digest('hex')
        ).toBe(entry.sha256)
      await expect(stat(path.join(out, '.captures.lock'))).rejects.toThrow()
    },
    HARNESS_START_TIMEOUT * 4
  )

  it('should refuse a folder another live process is writing, naming it', async () => {
    const out = path.join(scratch, 'held-elsewhere')
    await mkdir(out, { recursive: true })
    await writeFile(path.join(out, '.captures'), '')
    // This test's parent process: alive for as long as the test runs.
    await writeFile(path.join(out, '.captures.lock'), `${process.ppid} token`)
    await expect(prepareOut(out)).rejects.toThrow(
      `Another capture run (process ${process.ppid}) is writing ${out}`
    )
    expect(await readFile(path.join(out, '.captures.lock'), 'utf8')).toBe(`${process.ppid} token`)
  })

  it('should take over the lock of a run that stopped without releasing it', async () => {
    const out = path.join(scratch, 'stale')
    await mkdir(path.join(out, 'desktop'), { recursive: true })
    await writeFile(path.join(out, '.captures'), '')
    await writeFile(path.join(out, 'desktop', 'old.png'), 'x')
    // A process that has ended.
    const gone = spawnSync(process.execPath, ['-e', '']).pid!
    await writeFile(path.join(out, '.captures.lock'), `${gone} token`)
    const release = await prepareOut(out)
    await expect(stat(path.join(out, 'desktop'))).rejects.toThrow()
    expect(await readFile(path.join(out, '.captures.lock'), 'utf8')).toMatch(
      new RegExp(`^${process.pid} `)
    )
    await release()
    await expect(stat(path.join(out, '.captures.lock'))).rejects.toThrow()
    expect((await stat(path.join(out, '.captures'))).isFile()).toBe(true)
  })
})
