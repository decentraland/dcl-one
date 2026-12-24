// DOMAIN: the engine wasm's download (deploy/web/engine/engine.js) reports every chunk to the loader,
// also when no manifest and no Content-Length tell its size. The start-up watch takes a loader that
// reports nothing for a stalled boot, so a slow download must keep reporting.

import { afterEach, beforeAll, expect, it, vi } from 'vitest'

// built with the wasm, and not checked in
vi.mock('./pkg/webgpu_build.js', () => ({}))
// the scene sandbox binds browser internals as it is evaluated, and nothing here starts a scene
vi.mock('../../../deploy/web/engine/sandbox_host.js', () => ({ createSandboxHost: vi.fn() }))

type Download = (url: string, expectedSize: number | null, onProgress: (percent: number) => void, onDownloaded: () => void) => Promise<unknown>
let compileWasmWithProgress: Download

beforeAll(async () => {
  vi.stubGlobal('window', globalThis)
  // @ts-expect-error TS7016: plain JS served as is by the engine page, so it has no declarations
  ;({ compileWasmWithProgress } = await import('../../../deploy/web/engine/engine.js'))
})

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
  await compileWasmWithProgress('https://cdn.example/engine.wasm', null, (percent) => reports.push(percent), () => undefined)
  expect(reports.filter((percent) => percent === 0).length).toBeGreaterThanOrEqual(CHUNKS)
})

it('reports the percentage of a wasm whose size the manifest tells', async () => {
  vi.stubGlobal('fetch', async () => unsized())
  vi.stubGlobal('WebAssembly', { compileStreaming: streamed })
  const reports: number[] = []
  await compileWasmWithProgress('https://cdn.example/engine.wasm', CHUNKS * CHUNK_BYTES, (percent) => reports.push(percent), () => undefined)
  expect(reports).toEqual([20, 40, 60, 80, 100, 100])
})
