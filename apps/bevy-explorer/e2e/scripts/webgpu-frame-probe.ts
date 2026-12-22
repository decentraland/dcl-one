// Local experiment for the render worker's single, uncancelled frame request.
// Run with Node 24 and a built web app. Open the printed preview in foreground
// Chrome and look for [frame-probe] in the console. Keep the workload steady
// across several windows. Callback throughput cannot establish display FPS.
import { constants } from 'node:fs'
import { cp, lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DEFAULT_WEB_APP } from '../driver/paths.ts'
import { serveRealm } from '../driver/realm.ts'
import { serveWebApp } from '../driver/serve.ts'

type Frame = (stamp: number) => void
type RequestFrame = (callback: Frame) => number

// This function also runs in the browser. Keep it independent of module state.
// Bevy requests the next frame only after the scene handoff and GPU fence checks.
export function frameProbe(request: RequestFrame, cancel: (id: number) => void, now: () => number, report: (line: string) => void) {
  let early = false
  let pending: number | undefined
  let latest: number | undefined
  let waiting: Frame | undefined
  let previous: number | undefined
  let start = 0
  let intervals = 0
  let before = 0
  let wait = 0

  function tick(stamp: number): void {
    pending = request(tick)
    if (!waiting) {
      latest = stamp // Replace any unused tick. A stall must never create a burst of frames.
      return
    }
    const deliver = waiting
    waiting = undefined
    deliver(stamp)
  }

  return (callback: Frame): number => {
    const requested = now()
    function deliver(stamp: number): void {
      const time = now()
      if (previous === undefined) {
        start = time
      } else {
        intervals++
        before += requested - previous
        wait += time - requested
      }
      previous = time
      const elapsed = time - start
      if (elapsed >= 15_000) {
        report('[frame-probe] ' + JSON.stringify({
          mode: early ? 'early' : 'normal',
          intervals,
          callbacksPerSecond: 1000 * intervals / elapsed,
          meanBeforeRequestMs: before / intervals,
          meanWaitMs: wait / intervals
        }))
        early = !early
        if (early) pending = request(tick)
        else if (pending !== undefined) {
          cancel(pending)
          pending = undefined
          latest = undefined
        }
        previous = undefined
        intervals = before = wait = 0
      }
      callback(stamp)
    }

    if (!early) return request(deliver)
    if (waiting) throw new Error('The probe requires a single render frame consumer')
    if (latest === undefined) waiting = deliver
    else {
      const stamp = latest
      latest = undefined
      deliver(stamp)
    }
    // The worker awaits a Promise and ignores the handle. The browser request
    // belongs to the probe and stays armed even when the last tick was ready.
    return -1
  }
}

export function instrumentWorker(glue: string): string {
  const entry = 'export function __bevy_render_worker_main(canvas) {'
  const parts = glue.split(entry)
  if (parts.length !== 2) throw new Error('Expected one render worker entry in the web build')
  return parts.join(entry + `
    globalThis.requestAnimationFrame = (${frameProbe.toString()})(
      globalThis.requestAnimationFrame.bind(globalThis),
      globalThis.cancelAnimationFrame.bind(globalThis),
      () => performance.now(),
      line => console.log(line)
    );
  `)
}

if (import.meta.main) {
  const root = process.argv[2] ?? DEFAULT_WEB_APP
  const glue = 'engine/pkg/webgpu_build.js'
  const source = instrumentWorker(await readFile(path.join(root, glue), 'utf8'))
  const scratch = await mkdtemp(path.join(tmpdir(), 'webgpu-frame-probe-'))
  try {
    await cp(root, scratch, {
      recursive: true,
      mode: constants.COPYFILE_FICLONE,
      // Never write the instrumented glue through a link to the original build.
      filter: async file => !(await lstat(file)).isSymbolicLink()
    })
    await writeFile(path.join(scratch, glue), source)
    const realm = await serveRealm({ scenes: [], port: 0 })
    try {
      const app = await serveWebApp(scratch, 0)
      try {
        const url = new URL(app.url)
        url.search = new URLSearchParams({ preview: '', guest: '1', realm: realm.realm, position: '0,0' }).toString()
        console.log(url.href)
        await new Promise<void>((resolve) => {
          process.once('SIGINT', () => resolve())
          process.once('SIGTERM', () => resolve())
        })
      } finally {
        await app.close()
      }
    } finally {
      await realm.close()
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
