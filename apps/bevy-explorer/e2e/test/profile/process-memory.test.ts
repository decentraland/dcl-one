// The memory of the browser's processes, as each system reports it.
import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'
import type { BrowserProcess } from '../../driver/web.ts'
import { browserMemory, parseFootprint, parsePairs, parseSmaps, processMemory } from '../../profile/process-memory.ts'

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

  beforeEach(() => {
    processes = [{ id: 1, type: 'browser' }, { id: 2, type: 'renderer' }, { id: 3, type: 'renderer' }, { id: 4, type: 'GPU' }]
  })

  it("should take the largest renderer for the page's", async () => {
    const memory = await browserMemory(processes, async () => new Map([[1, 100], [2, 40], [3, 900], [4, 300]]))
    assert.deepEqual(memory, { rendererMiB: 900, gpuProcessMiB: 300, browserMiB: 1340 })
  })

  it('should give no number for a process that was not read', async () => {
    assert.deepEqual(await browserMemory(processes, async () => new Map()), { rendererMiB: null, gpuProcessMiB: null, browserMiB: null })
  })
})
