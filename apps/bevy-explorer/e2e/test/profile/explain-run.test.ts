// The recording that `perf explain` reads: when it starts and ends, and the builds it takes.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import type { DclDevClient } from '../../driver/dcl-dev.ts'
import type { ScenarioClient } from '../../driver/run-scenario.ts'
import { namesFunctions, TraceMeasure } from '../../profile/explain-run.ts'

describe('when a run is recorded', () => {
  let calls: string[]
  let end: () => Promise<{ lost: boolean }>
  let tracing: TraceMeasure
  let client: ScenarioClient

  beforeEach(() => {
    calls = []
    end = async () => ({ lost: false })
    const real = {
      explorer: { worldState: async () => void calls.push('answers') },
      home: { url: 'https://dcl.example', name: 'home' },
      messages: {},
      worldUrl: (name: string) => `https://dcl.example/${name}`,
      close: async () => void calls.push('closes'),
      trace: async () => {
        calls.push('starts')
        return { mark: async (name: string) => void calls.push(name), end: async (file: string) => (calls.push(`writes ${file}`), end()) }
      }
    } as unknown as DclDevClient
    tracing = new TraceMeasure(real, 'trace.gz', 0)
    client = tracing.over(real)
  })

  it('should start once, before the first phase, and mark each phase when the client answers again', async () => {
    await tracing.begin()
    await tracing.end()
    await tracing.begin()
    assert.deepEqual(calls, ['starts', 'answers', 'phase 0 from', 'phase 0 to', 'phase 1 from'])
  })

  it('should count a phase that failed', async () => {
    await tracing.begin()
    tracing.taken()
    await tracing.begin()
    assert.equal(calls.at(-1), 'phase 1 from')
  })

  it('should write the trace while the client is still open, and once', async () => {
    await tracing.begin()
    await client.close()
    await client.close()
    assert.deepEqual(calls.slice(-3), ['writes trace.gz', 'closes', 'closes'])
    assert.equal(tracing.lost, false)
  })

  it('should have no trace, and still close, when the run ended before its first phase', async () => {
    await client.close()
    assert.deepEqual([calls, tracing.lost, tracing.problem], [['closes'], undefined, undefined])
  })

  it('should stay the client that the scenario needs', () => {
    assert.equal(client.worldUrl('a.dcl.eth'), 'https://dcl.example/a.dcl.eth')
  })

  describe('and the browser goes away before the trace is written', () => {
    beforeEach(() => {
      end = async () => {
        throw new Error('Chrome exited')
      }
    })

    it('should close the client and keep the reason', async () => {
      await tracing.begin()
      await client.close()
      assert.equal(calls.at(-1), 'closes')
      assert.deepEqual([tracing.lost, String(tracing.problem)], [undefined, 'Error: Chrome exited'])
    })
  })
})

describe("when a build's engine is asked for its functions' names", () => {
  let folder: string
  let write: (...sections: [id: number, content: Buffer][]) => Promise<void>

  /** The length of a section, in the 7-bit groups that the format has. */
  const leb = (value: number): number[] => (value < 128 ? [value] : [(value & 127) | 128, ...leb(value >> 7)])
  const custom = (name: string, content = ''): [number, Buffer] => [0, Buffer.from([name.length, ...Buffer.from(name + content)])]

  beforeEach(async () => {
    folder = await mkdtemp(path.join(tmpdir(), 'names-'))
    const pkg = path.join(folder, 'engine', 'pkg')
    await mkdir(pkg, { recursive: true })
    write = (...sections) =>
      writeFile(path.join(pkg, 'webgpu_build_bg.wasm'), Buffer.concat([Buffer.from('\0asm\x01\0\0\0', 'latin1'), ...sections.flatMap(([id, content]) => [Buffer.from([id, ...leb(content.length)]), content])]))
  })

  afterEach(() => rm(folder, { recursive: true, force: true }))

  it('should find them behind sections of any length', async () => {
    await write([1, Buffer.alloc(100)], [10, Buffer.alloc(300_000)], custom('producers', 'x'), custom('name', 'x'))
    assert.equal(await namesFunctions(folder), true)
  })

  it('should not take a section of another name, or a name inside another section, for them', async () => {
    await write([10, custom('name')[1]], custom('names'), custom('target_features'))
    assert.equal(await namesFunctions(folder), false)
  })

  it('should fail for a folder without an engine', async () => {
    await assert.rejects(namesFunctions(path.join(folder, 'engine')), /ENOENT/)
  })
})
