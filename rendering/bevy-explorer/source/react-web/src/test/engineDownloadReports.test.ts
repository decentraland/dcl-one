// DOMAIN: the engine wasm's download (deploy/web/engine/engine.js) reports every chunk to the loader,
// also when no manifest and no Content-Length tell its size. The start-up watch takes a loader that
// reports nothing for a stalled boot, so a slow download must keep reporting. engine.js imports the
// wasm-bindgen glue, which is built and not checked in, so its download functions run from its source.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

type Download = (url: string, expectedSize: number | null, onProgress: (percent: number) => void, onDownloaded: () => void) => Promise<unknown>

function downloader(): Download {
  const source = readFileSync(join(process.cwd(), '../deploy/web/engine/engine.js'), 'utf8')
  const from = source.indexOf('/**\n * Fetches a URL with download progress tracking.')
  const to = source.indexOf('/**\n * Initializes the WASM engine')
  const percentOf = source.match(/^const percentOf = .*$/m)?.[0] ?? ''
  if (from < 0 || to < from) throw new Error('engine.js no longer holds its download functions where this test reads them')
  return new Function(`${percentOf}\n${source.slice(from, to)}\nreturn compileWasmWithProgress`)() as Download
}

const CHUNKS = 5
const CHUNK_BYTES = 8

/** A wasm response of CHUNKS chunks, as the page fetches it; it does not say its size. */
function unsized(): Response {
  return new Response(
    new ReadableStream({
      start(c) {
        for (let i = 0; i < CHUNKS; i++) c.enqueue(new Uint8Array(CHUNK_BYTES))
        c.close()
      }
    })
  )
}

const streamed = (r: Response): Promise<unknown> => r.arrayBuffer()
const refused = (): Promise<unknown> => Promise.reject(new TypeError('wrong MIME type'))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it.each([
  ['streamed into the compiler', streamed],
  ['buffered, after the streaming compile was refused', refused]
])('reports each chunk of a wasm of unknown size, %s', async (_, compileStreaming) => {
  vi.stubGlobal('fetch', async () => unsized())
  vi.stubGlobal('WebAssembly', { compileStreaming, compile: async () => ({}) })
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const reports: number[] = []
  await downloader()('https://cdn.example/engine.wasm', null, (percent) => reports.push(percent), () => undefined)
  expect(reports.filter((percent) => percent === 0).length).toBeGreaterThanOrEqual(CHUNKS)
})

it('reports the percentage of a wasm whose size the manifest tells', async () => {
  vi.stubGlobal('fetch', async () => unsized())
  vi.stubGlobal('WebAssembly', { compileStreaming: streamed })
  const reports: number[] = []
  await downloader()('https://cdn.example/engine.wasm', CHUNKS * CHUNK_BYTES, (percent) => reports.push(percent), () => undefined)
  expect(reports).toEqual([20, 40, 60, 80, 100, 100])
})
