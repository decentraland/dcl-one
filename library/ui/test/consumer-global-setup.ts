import path from 'node:path'
import process from 'node:process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { build } from 'vite'
import { findBrowser, openSession } from '../figma/review/scripts/capture-browser.mjs'

export const WARM_UP_ENTRY = 'test/consumer/photo-browser.tsx'

/**
 * Pays the runner's cold start once, before the consumer workers start: one small production build and one
 * Chromium start, in series. Without it the first suites of a run all pay it at once inside their `beforeAll`.
 * A failure fails the run with its own error.
 */
export default async function setup(): Promise<void> {
  const root = path.resolve(import.meta.dirname, '..')
  const scratch = await mkdtemp(path.join(tmpdir(), 'consumer-warm-up-'))
  try {
    await build({
      configFile: false,
      root,
      logLevel: 'silent',
      define: { 'process.env.NODE_ENV': JSON.stringify('production') },
      resolve: { dedupe: ['react', 'react-dom'] },
      build: {
        outDir: scratch,
        emptyOutDir: true,
        lib: { entry: path.join(root, WARM_UP_ENTRY), formats: ['es'], fileName: 'fixture' }
      }
    })
    const session = await openSession(
      await findBrowser([
        process.env.BROWSER_PATH,
        process.env.CHROME_PATH,
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser'
      ])
    )
    await session.close()
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
