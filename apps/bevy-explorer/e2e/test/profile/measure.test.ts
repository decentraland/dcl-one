// What a phase's readings are made of, on probes that read nothing real.
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'node:test'
import type { Reading } from '../../driver/run-scenario.ts'
import { until } from '../../driver/wait.ts'
import { PhaseMeasure, summarize, type Probe } from '../../profile/measure.ts'

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const happens = (what: string, done: () => boolean): Promise<boolean> => until(done, Boolean, { timeoutMs: 10_000, intervalMs: 1, what })

describe('when a phase is measured', () => {
  let calls: string[]
  let value: number | null
  let probe: Probe
  let measure: PhaseMeasure

  beforeEach(() => {
    calls = []
    value = 1
    probe = {
      begin: async () => void calls.push('begin'),
      sample: async () => (calls.push('sample'), { memory: value }),
      end: async () => (calls.push('end'), { textures: 7 })
    }
    measure = new PhaseMeasure([probe], 5)
  })

  afterEach(() => measure.stop())

  it('should read once even when the phase ends at once, and the heavy ones last', async () => {
    await measure.begin()
    const readings = await measure.end()
    assert.deepEqual(readings, { memory: { value: 1, peak: 1 }, textures: { value: 7, peak: 7 } })
    assert.deepEqual([calls[0], calls.at(-1)], ['begin', 'end'])
  })

  it('should read again and again while it lasts', async () => {
    await measure.begin()
    await happens('a fourth reading', () => calls.filter((call) => call === 'sample').length > 3)
    assert.ok(!calls.includes('end'))
  })

  it('should stop reading once the run is over inside the phase', async () => {
    await measure.begin()
    await measure.stop()
    const before = calls.length
    await pause(30)
    assert.equal(calls.length, before)
  })

  it('should start from nothing in the next phase', async () => {
    value = 100
    await measure.begin()
    await measure.end()
    value = 2
    await measure.begin()
    assert.deepEqual((await measure.end()).memory, { value: 2, peak: 2 })
  })

  it('should still tell the last readings before the client stopped answering', async () => {
    const readings = [400, 900, 700]
    probe.sample = async () => {
      if (readings.length === 0) throw new Error('the page crashed')
      return { memory: readings.shift()! }
    }
    await measure.begin()
    measure.hold()
    await happens('the last reading', () => readings.length === 0)
    await assert.rejects(measure.end(), /the page crashed/)
    assert.deepEqual(measure.taken(), { memory: { value: 700, peak: 900 } })
  })

  it('should not carry a failure or a reading into the next phase', async () => {
    const sample = probe.sample
    probe.sample = async () => {
      throw new Error('a hiccup')
    }
    await measure.begin()
    probe.sample = sample
    await measure.begin()
    assert.deepEqual((await measure.end()).memory, { value: 1, peak: 1 })
  })

  it('should fail the phase when the client stops answering', async () => {
    probe.sample = async () => {
      throw new Error('the page crashed')
    }
    await measure.begin()
    await assert.rejects(measure.end(), /the page crashed/)
  })
})

describe('when the samples of a phase become one reading', () => {
  const read = (...samples: [boolean, number | null][]): Reading => summarize(samples.map(([held, memory]) => ({ held, readings: { memory } }))).memory!

  it('should settle at the median of the second half of the hold', () => {
    assert.deepEqual(read([false, 900], [true, 500], [true, 400], [true, 301], [true, 300], [true, 299], [true, 999]), { value: 300, peak: 999 })
  })

  it('should settle at the last reading when the phase did not hold', () => {
    assert.deepEqual(read([false, 900], [false, 450]), { value: 450, peak: 900 })
  })

  it('should not take a value that could not be read for 0', () => {
    assert.deepEqual(read([true, null], [true, 10], [true, null], [true, 20]), { value: 20, peak: 20 })
    assert.deepEqual(read([true, null], [true, null]), { value: null, peak: null })
  })
})
