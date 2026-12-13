// captures/capture.ts (`pnpm exec tsx captures/capture.ts`): photographs every view of captures/views.tsx, at each viewport, from a production build of this
// commit, and writes the images and a manifest.json to captures/out (or --out). See the README's "Screen captures".
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { findBrowser, openSession } from '../figma/review/scripts/capture-browser.mjs'
import { releaseHarness } from '../test/release-harness'
import { buildFixture } from '../test/fixture-build'
import {
  capturePath,
  checkViewIds,
  imageSize,
  missingTexts,
  parseCaptureArgs,
  selectViews,
  type CaptureManifest,
  type CaptureOptions,
  type ManifestEntry
} from './options'

const ROOT = path.resolve(import.meta.dirname, '..')
const ENTRY = 'captures/entry.tsx'
/** The pictures views show, served at /assets/<name>: the gallery's, whose NOTICE gives their sources. */
const ASSETS = path.join(ROOT, 'gallery', 'src', 'examples', 'assets')
/** Marks a folder this tool writes, from the moment it empties it: a run that stops halfway leaves it, and no manifest. */
const MARKER = '.captures'
/** Held by the one run writing a folder, from before it empties it until its manifest is published: `<pid> <token>`. */
const LOCK = '.captures.lock'
/** The folders this process is writing, so a second run in the same process is refused as one in another would be. */
const writing = new Set<string>()
/** How long one view may take to draw and settle. */
const VIEW_TIMEOUT = 30_000
/** How long a drawn view may take to show its texts (a state some views reach after their first render). */
const SHOWS_TIMEOUT = 5_000

type Session = Awaited<ReturnType<typeof openSession>>
type View = { id: string; title: string; shows: string[] }

// In the page: wait for the fonts and every image, then end each animation that ends and stop each one that loops
// (a spinner) at its start, until none is left running, and leave a frame for the settled styles to paint. The same
// commit then gives the same pixels.
const SETTLE = `(async () => {
  const within = (promise, label) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(label)), 10000))])
  await within(document.fonts.ready, 'fonts did not load')
  await within(Promise.all([...document.images].map((image) => image.decode())), 'an image did not decode')
  for (let round = 0; round < 20; round++) {
    let running = 0
    for (const animation of document.getAnimations()) {
      const timing = animation.effect?.getComputedTiming()
      if (!timing || timing.endTime === Infinity) {
        animation.pause()
        animation.currentTime = 0
      } else if (animation.playState !== 'finished') {
        running++
        animation.finish()
      }
    }
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    if (!running) return
  }
  throw new Error('animations kept starting')
})()`

// In the page: wait, a frame at a time, until it shows every text of `shows`, compared as missingTexts does.
const SHOWN = (shows: readonly string[]) => `(async (shows) => {
  const normal = (value) => value.replace(/\\s+/g, ' ').trim().toLowerCase()
  const end = Date.now() + ${SHOWS_TIMEOUT}
  do {
    const page = normal(document.body.innerText)
    if (shows.every((text) => page.includes(normal(text)))) return
    await new Promise((resolve) => requestAnimationFrame(resolve))
  } while (Date.now() < end)
})(${JSON.stringify(shows)})`

async function evaluate<T>(session: Session, expression: string): Promise<T> {
  const result = (await session.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  })) as {
    result: { value: T }
    exceptionDetails?: { text: string; exception?: { description?: string } }
  }
  if (result.exceptionDetails)
    throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
  return result.result.value
}

function within<T>(promise: Promise<T>, milliseconds: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${label} took over ${milliseconds / 1000} s`)),
        milliseconds
      )
    })
  ]).finally(() => clearTimeout(timer))
}

function stamp(): { commit: string; dirty: boolean } {
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim()
  return {
    commit: git('rev-parse', 'HEAD'),
    dirty: git('status', '--porcelain', '--', '.').length > 0
  }
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: it runs, as another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const code = (error: unknown) => (error as NodeJS.ErrnoException).code

/**
 * Takes `out` for this run: one writer at a time, from before it empties the folder until it releases it after
 * publishing its manifest. A second run is refused while the first runs; the lock of a run that stopped without
 * releasing it (its process is gone) is taken over. Then empties the folder and marks it as this tool's: a new or empty
 * folder, or one this tool wrote before. Any other folder is refused untouched, so a mistyped --out never deletes
 * someone's files. Resolves to the release.
 */
export async function prepareOut(out: string): Promise<() => Promise<void>> {
  const entries = await readdir(out).catch((error: unknown): string[] => {
    if (code(error) === 'ENOENT') return []
    throw error
  })
  if (entries.length && !entries.includes(MARKER))
    throw new Error(
      `${out} is not empty and the capture tool did not write it; give --out a new folder`
    )
  await mkdir(out, { recursive: true })
  const key = path.resolve(out)
  const lock = path.join(out, LOCK)
  const busy = (holder: string) =>
    new Error(
      `Another capture run (process ${holder.split(' ')[0] || '?'}) is writing ${out}; wait for it, or remove ${lock} if none is`
    )
  if (writing.has(key)) throw busy(String(process.pid))
  const mine = `${process.pid} ${randomUUID()}`
  const take = async () => {
    try {
      await writeFile(lock, mine, { flag: 'wx' })
      return true
    } catch (error) {
      if (code(error) === 'EEXIST') return false
      throw error
    }
  }
  if (!(await take())) {
    const held = await readFile(lock, 'utf8').catch(() => '')
    const pid = Number(held.split(' ')[0])
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && alive(pid)) throw busy(held)
    // A run that stopped without releasing it. Move its lock aside atomically: of two runs taking it over, one moves
    // it, and the other finds it gone and races for a fresh one.
    const aside = `${lock}.${randomUUID()}`
    try {
      await rename(lock, aside)
      const moved = await readFile(aside, 'utf8')
      if (moved !== held) {
        // Not the stale lock: a run took it over between the read and the move. Give it back.
        await rename(aside, lock)
        throw busy(moved)
      }
      await rm(aside, { force: true })
    } catch (error) {
      if (code(error) !== 'ENOENT') throw error
    }
    if (!(await take())) throw busy(await readFile(lock, 'utf8').catch(() => ''))
  }
  writing.add(key)
  const release = async () => {
    writing.delete(key)
    await rm(lock, { force: true })
  }
  try {
    for (const entry of await readdir(out))
      if (entry !== LOCK) await rm(path.join(out, entry), { recursive: true, force: true })
    await writeFile(path.join(out, MARKER), '')
  } catch (error) {
    await release()
    throw error
  }
  return release
}

/** Serves the build, the pictures and the backdrop; records each path it could not answer. */
async function serve(
  scratch: string,
  backdrop: Buffer | undefined,
  missing: string[]
): Promise<Server> {
  const notFound = (pathname: string, response: import('node:http').ServerResponse) => {
    missing.push(pathname)
    response.writeHead(404).end()
  }
  const server = createServer((request, response) => {
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname
    if (pathname === '/') {
      response
        .writeHead(200, { 'content-type': 'text/html' })
        .end(
          '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script type="module" src="/fixture.js"></script>'
        )
      return
    }
    if (pathname === '/backdrop' && backdrop) {
      response.writeHead(200, { 'content-type': 'application/octet-stream' }).end(backdrop)
      return
    }
    if (pathname === '/favicon.ico') {
      response.writeHead(204).end()
      return
    }
    const asset = /^\/assets\/([a-z0-9-]+\.webp)$/.exec(pathname)?.[1]
    const file = asset
      ? path.join(ASSETS, asset)
      : pathname === '/fixture.js' || pathname === '/fixture.css'
        ? path.join(scratch, pathname.slice(1))
        : undefined
    if (!file) {
      notFound(pathname, response)
      return
    }
    const type = asset ? 'image/webp' : pathname.endsWith('.js') ? 'text/javascript' : 'text/css'
    readFile(file).then(
      (bytes) => response.writeHead(200, { 'content-type': type }).end(bytes),
      () => notFound(pathname, response)
    )
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen({ port: 0, host: '127.0.0.1' }, () => resolve())
  })
  return server
}

type Marks = { runtime: number; console: number; requests: number; missing: number }

/** What went wrong since `since`: a capture of a page that threw or failed a request is not the screen. */
function problems(session: Session, missing: readonly string[], since: Marks): string[] {
  return [
    ...session.runtimeErrors.slice(since.runtime).map((error) => `runtime error: ${error}`),
    ...session.consoleErrors.slice(since.console).map((error) => `console error: ${error}`),
    ...session.requestFailures
      .slice(since.requests)
      .map((failure) => `request failed: ${failure.url ?? ''} ${failure.error}`),
    ...missing.slice(since.missing).map((pathname) => `not found: ${pathname}`)
  ]
}

export async function capture(
  options: CaptureOptions,
  {
    log = console.log,
    entry = ENTRY,
    onCapture
  }: {
    log?: (line: string) => void
    /** The page to build, under library/ui: one that mounts the capture page, as captures/entry.tsx does. */
    entry?: string
    /** Awaited after each image is written, before the next: what a test holds a run with. */
    onCapture?: (capture: ManifestEntry) => Promise<void> | void
  } = {}
): Promise<CaptureManifest> {
  const backdrop = options.backdrop ? await readFile(options.backdrop) : undefined
  // Its own temporary folder: buildFixture empties the folder it builds into.
  const scratch = await mkdtemp(path.join(tmpdir(), 'ui-captures-'))
  const missing: string[] = []
  let server: Server | undefined
  let session: Session | undefined
  let release: (() => Promise<void>) | undefined
  try {
    await buildFixture(entry, scratch)
    server = await serve(scratch, backdrop, missing)
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/${backdrop ? '?backdrop' : ''}`
    session = await openSession(await findBrowser())
    const opened = session
    const { product: browser } = (await opened.send('Browser.getVersion')) as { product: string }

    await opened.navigate(origin)
    const views = await evaluate<View[]>(opened, 'window.captureViews()')
    checkViewIds(views.map((view) => view.id))
    const selected = selectViews(
      views.map((view) => view.id),
      options.views
    )
    release = await prepareOut(options.out)

    const { commit, dirty } = stamp()
    const captures: ManifestEntry[] = []
    for (const viewport of options.viewports) {
      await opened.send('Emulation.setDeviceMetricsOverride', {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: options.scale,
        mobile: viewport.mobile
      })
      for (const id of selected) {
        const view = views.find((candidate) => candidate.id === id)!
        const where = `${viewport.name} ${id}`
        const since = {
          runtime: opened.runtimeErrors.length,
          console: opened.consoleErrors.length,
          requests: opened.requestFailures.length,
          missing: missing.length
        }
        try {
          // A fresh page per view: nothing one view leaves behind (focus, a portal, a timer) reaches the next.
          await opened.navigate(origin)
          await within(
            (async () => {
              await evaluate(opened, `window.captureDraw(${JSON.stringify(id)})`)
              await evaluate(opened, SHOWN(view.shows))
              await evaluate(opened, SETTLE)
            })(),
            VIEW_TIMEOUT,
            'drawing and settling'
          )
        } catch (error) {
          // With what the page reported meanwhile: a picture it could not find is why one did not decode.
          throw new Error(
            [
              `${where}: ${error instanceof Error ? error.message : String(error)}`,
              ...problems(opened, missing, since)
            ].join('\n'),
            { cause: error }
          )
        }
        const page = await evaluate<{ width: number; text: string }>(
          opened,
          '({ width: document.documentElement.clientWidth, text: document.body.innerText })'
        )
        const found = problems(opened, missing, since)
        if (page.width !== viewport.width)
          found.push(`laid out ${page.width} px wide, not ${viewport.width}`)
        for (const text of missingTexts(page.text, view.shows))
          found.push(`does not show ${JSON.stringify(text)}`)
        if (found.length) throw new Error(`${where}:\n${found.join('\n')}`)

        const shot = (await opened.send('Page.captureScreenshot', {
          format: options.format,
          ...(options.format === 'webp' ? { quality: options.quality } : {})
        })) as { data: string }
        const file = capturePath(viewport, id, options.format)
        const target = path.join(options.out, file)
        await mkdir(path.dirname(target), { recursive: true })
        await writeFile(target, Buffer.from(shot.data, 'base64'))
        const written = await readFile(target)
        captures.push({
          id,
          title: view.title,
          viewport: viewport.name,
          file,
          ...imageSize(written),
          bytes: written.length,
          sha256: sha256(written)
        })
        await onCapture?.(captures.at(-1)!)
        log(where)
      }
    }
    const manifest: CaptureManifest = {
      commit,
      dirty,
      capturedAt: new Date().toISOString(),
      browser,
      format: options.format,
      scale: options.scale,
      backdrop: backdrop ? sha256(backdrop) : null,
      captures
    }
    // Last, once every selected image is written, and whole: written aside, then renamed into place. A folder
    // without it holds an unfinished run.
    const pending = path.join(options.out, `.manifest.${randomUUID()}.json`)
    await writeFile(pending, `${JSON.stringify(manifest, null, 2)}\n`)
    await rename(pending, path.join(options.out, 'manifest.json'))
    return manifest
  } finally {
    try {
      await release?.()
    } finally {
      await releaseHarness({ session, server, scratch })
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseCaptureArgs(process.argv.slice(2), path.join(ROOT, 'captures', 'out'))
    options.out = path.resolve(options.out)
    const manifest = await capture(options)
    console.log(
      `${manifest.captures.length} captures of ${manifest.commit.slice(0, 10)}${manifest.dirty ? ' (with local changes)' : ''} in ${options.out}`
    )
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
