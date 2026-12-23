// The memory of the browser's processes, as each system reports it.
import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'
import type { BrowserProcess } from '../../driver/web.ts'
import { browserMemory, type BrowserMemory, parseFootprint, parsePairs, parseSmaps, processMemory } from '../../profile/process-memory.ts'

const MIB = 1024 * 1024

describe("when a system's report is read", () => {
  it("should take each process's footprint on macOS", () => {
    const report = [
      '======================================================================',
      `Google Chrome Helper (Renderer) [412]: 64-bit    Footprint: ${300 * MIB} B (16384 bytes per page)`,
      '    300 B        0 B          0 B          5    MALLOC_SMALL',
      `Google Chrome [410]: 64-bit    Footprint: ${50 * MIB} B (16384 bytes per page)`,
      '======================================================================',
      `Summary Footprint: ${350 * MIB} B`
    ].join('\n')
    assert.deepEqual([...parseFootprint(report)], [[412, 300], [410, 50]])
  })

  it('should count swapped pages on Linux', () => {
    assert.equal(parseSmaps('Rss:  9999 kB\nPss:  2048 kB\nPss_Dirty:  1 kB\nSwap:  7777 kB\nSwapPss:  1024 kB\n'), 3)
  })

  it('should take one process a line on Windows', () => {
    assert.deepEqual([...parsePairs(`4120 ${2 * MIB}\r\n77 ${MIB}\r\n`)], [[4120, 2], [77, 1]])
  })
})

describe('when a process is measured on this system', () => {
  it('should find this one, and leave out one that is gone', async () => {
    const memory = await processMemory([process.pid, 2 ** 22 + 12_345])
    assert.deepEqual([...memory.keys()], [process.pid])
    assert.ok(memory.get(process.pid)! > 10 && memory.get(process.pid)! < 4096, `${memory.get(process.pid)} MiB`)
  })
})

describe("when the browser's memory is measured", () => {
  let processes: BrowserProcess[]
  let notes: string[]
  let running: number[]

  beforeEach(() => {
    processes = [{ id: 1, type: 'browser' }, { id: 2, type: 'renderer' }, { id: 3, type: 'renderer' }, { id: 4, type: 'GPU' }]
    notes = []
    running = [1, 2, 3, 4]
  })

  const measured = (memory: [number, number][] | Error): Promise<BrowserMemory> =>
    browserMemory(
      processes,
      (problem) => notes.push(problem),
      async () => {
        if (memory instanceof Error) throw memory
        return new Map(memory)
      },
      (pid) => running.includes(pid)
    )

  it("should take the largest renderer for the page's", async () => {
    assert.deepEqual(await measured([[1, 100], [2, 40], [3, 900], [4, 300]]), { rendererMiB: 900, gpuProcessMiB: 300, browserMiB: 1340 })
    assert.deepEqual(notes, [])
  })

  it('should leave out a process that ended meanwhile', async () => {
    running = [1, 3, 4]
    assert.deepEqual(await measured([[1, 100], [3, 900], [4, 300]]), { rendererMiB: 900, gpuProcessMiB: 300, browserMiB: 1300 })
    assert.deepEqual(notes, [])
  })

  it('should not tell too little when one that runs could not be read', async () => {
    assert.deepEqual(await measured([[1, 100], [2, 40], [4, 300]]), { rendererMiB: null, gpuProcessMiB: 300, browserMiB: null })
    assert.match(notes.join(), /of type renderer$/)
  })

  it('should go on without the numbers, and say why, when the reader fails', async () => {
    assert.deepEqual(await measured(new Error('Command failed: footprint\nmore')), { rendererMiB: null, gpuProcessMiB: null, browserMiB: null })
    assert.match(notes.join(), /Command failed: footprint$/)
  })
})
