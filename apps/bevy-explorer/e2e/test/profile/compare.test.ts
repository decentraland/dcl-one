// Two builds in pairs of launches: which pairs count, and when their differences give a verdict.
import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'
import { RefusedError, type Phase } from '../../driver/run-scenario.ts'
import { comparedLines, comparePairs, judge, METRICS, type Compared, type Launched, type Launches, type Pair, pairLine, type Side } from '../../profile/compare.ts'
import type { RunRecord } from '../../profile/record.ts'

/** A stay in a place, with the engine's memory there. */
const stay = (place: string, engineMiB: number | null, more: Partial<Phase> = {}): Phase => ({ name: `at ${place}`, startMs: 0, durationMs: 1, heldMs: 1, marks: {}, readings: { engineMiB: { value: engineMiB, peak: engineMiB } }, ...more })

function record(phases: Phase[], more: Partial<RunRecord> = {}): RunRecord {
  return {
    schema: 1,
    kind: 'measure',
    scenario: 'tour',
    params: {},
    startedAt: '',
    settings: { gpu: 'GPU', view: { width: 1, height: 1, pixelRatio: 1 }, headless: false, holdSeconds: null },
    client: { target: 'app', version: 'bevy-web-1', optimized: true, versionChecked: true, browser: 'Chrome', convertedAssets: null, featureFlags: 'service', guest: 'reused' },
    machine: { os: '', arch: '', cpu: '', cores: 1, memoryGiB: 1, node: '' },
    load: { before: null, after: null },
    phases,
    invalid: [],
    notes: [],
    ...more
  }
}

/** A run that comes back to a place with `left` MiB more. */
const leaves = (left: number, more: Partial<RunRecord> = {}): RunRecord => record([stay('plaza', 100), stay('world', 0), stay('plaza', 100 + left)], more)

/** Every launch of the pairs gave its number. */
const fine: Launches = { base: { made: 6, failed: 0 }, change: { made: 6, failed: 0 } }
const pairs = (...values: number[]): Pair[] => values.map((value) => ({ first: 'base', values: { base: 0, change: value }, dropped: [] }))

describe('when a run is reduced to one number', () => {
  it('should average what the places grew by a visit once the caches are full', () => {
    const phases = [100, 150, 200, 202, 204].flatMap((plaza, visit) => [stay('plaza', plaza), stay('world', 300 + visit * 4)])
    assert.equal(METRICS.engineGrowth!.of(record(phases)), 3)
  })

  it('should give no growth when one of the places was visited too little for it', () => {
    const phases = [...[1, 2, 3, 4, 5].map((value) => stay('plaza', value)), stay('world', 1), stay('world', 2)]
    assert.equal(METRICS.engineGrowth!.of(record(phases)), undefined)
  })

  it('should take what the first return to a place left', () => {
    assert.equal(METRICS.engineLeft!.of(record([stay('plaza', 100), stay('world', 500), stay('plaza', 140), stay('world', 1), stay('plaza', 900)])), 40)
  })

  it('should give none for a place that was not visited again, or not read', () => {
    assert.equal(METRICS.engineLeft!.of(record([stay('plaza', 100), stay('world', 500)])), undefined)
    assert.equal(METRICS.engineLeft!.of(record([stay('plaza', 100), stay('plaza', null)])), undefined)
  })
})

describe('when pairs are judged', () => {
  for (const [what, values, verdict] of [
    ['every difference is above zero', [1, 2, 3, 4, 5, 6], 'more'],
    ['every difference is below zero', [-1, -2, -3, -4, -5, -6], 'less'],
    ['one of six differs from the rest', [1, 2, 3, 4, 5, -1], 'none'],
    ['one of six is zero', [1, 2, 3, 4, 5, 0], 'none'],
    ['one of nine differs from the rest', [1, 2, 3, 4, 5, 6, 7, 8, -1], 'more'],
    ['there are five, however alike', [5, 5, 5, 5, 5], 'none'],
    ['there are none', [], 'none']
  ] as const) {
    it(`should say ${verdict} when ${what}`, () => {
      assert.equal(judge('engineLeft', pairs(...values), fine).verdict, verdict)
    })
  }

  it('should leave out a pair that does not count', () => {
    const { median, interval } = judge('engineLeft', [...pairs(1, 1, 1, 1, 1, 1), { first: 'base', values: { base: 0, change: -100 }, dropped: ['why'] }], fine)
    assert.deepEqual([median, interval], [1, { low: 1, high: 1, confidence: 0.96875 }])
  })
})

describe('when two builds are run in pairs', () => {
  let launches: [Side, number][]
  /** What a side leaves in a pair. */
  let answer: (side: Side, pair: number) => Launched | undefined
  const compare = (count: number): Promise<Compared | undefined> =>
    comparePairs('engineLeft', count, async (side, pair) => {
      launches.push([side, pair])
      return answer(side, pair)
    })

  beforeEach(() => {
    launches = []
    answer = (side) => ({ record: leaves(side === 'base' ? 10 : 15) })
  })

  it('should alternate which build goes first', async () => {
    await compare(3)
    assert.deepEqual(launches, [['base', 1], ['change', 1], ['change', 2], ['base', 2], ['base', 3], ['change', 3]])
  })

  it('should take the difference as what the change has more', async () => {
    assert.deepEqual((await compare(6))!.interval, { low: 5, high: 5, confidence: 0.96875 })
  })

  describe("and launches of the change crash", () => {
    beforeEach(() => {
      answer = (side, pair) => ({ record: leaves(side === 'base' ? 10 : 5), ...(side === 'change' && pair % 3 === 0 ? { error: new Error('the page crashed') } : {}) })
    })

    it('should count them, whatever the pairs that are left say', async () => {
      const { launches: made, verdict } = (await compare(6))!
      assert.deepEqual([made.base.failed, made.change.failed > 0, verdict], [0, true, 'less'])
      assert.equal(made.base.made + made.change.made, launches.length)
    })
  })

  describe('and the scenario gives no such number', () => {
    beforeEach(() => {
      answer = () => ({ record: record([stay('plaza', 100)]) })
    })

    it('should stop at the first launch and say what it needs', async () => {
      await assert.rejects(compare(6), /the base's first launch gave no engineLeft\. The scenario needs two stays in one place/)
      assert.equal(launches.length, 1)
    })
  })

  describe('and the user ends it', () => {
    beforeEach(() => {
      answer = (_, pair) => (pair === 2 ? undefined : { record: leaves(1) })
    })

    it('should start no other launch and give nothing', async () => {
      assert.equal(await compare(6), undefined)
      assert.equal(launches.length, 3)
    })
  })

  for (const [what, spoiled, why] of [
    ['a scenario that failed', { record: leaves(1, { error: 'it fell' }), error: new Error('it fell') }, /^base: it failed: it fell$/],
    ['a client that did not open', { error: new Error('no lobby') }, /^base: it did not open: no lobby$/],
    ['a lost connection', { record: leaves(1, { invalid: ['the connection was lost in: at plaza'] }) }, /^base: the connection was lost/],
    ['an empty cache', { record: record([stay('plaza', 1, { readings: { engineMiB: { value: 1, peak: 1 }, filesDownloaded: { value: 9, peak: 9 } } }), stay('plaza', 2)]) }, /^base: a fifth of its files or more were downloaded/]
  ] as const) {
    describe(`and one launch had ${what}`, () => {
      beforeEach(() => {
        answer = (side, pair) => (pair === 1 ? (spoiled as unknown as Launched) : { record: leaves(side === 'base' ? 10 : 15) })
      })

      it('should drop its pair without the other launch, say why and run another', async () => {
        const { pairs: ran } = (await compare(2))!
        assert.deepEqual(launches.map(([, pair]) => pair), [1, 2, 2, 3, 3])
        assert.match(ran[0]!.dropped.join(), why)
        assert.deepEqual(ran.slice(1).map(({ dropped, first }) => [dropped, first]), [[[], 'base'], [[], 'change']])
      })
    })
  }

  describe('and a scene was deployed between the launches of a pair', () => {
    beforeEach(() => {
      const enter = (scene: string): Phase => ({ ...stay('plaza', 1), name: 'enter plaza', heldMs: undefined, scene })
      answer = (side) => ({ record: record([enter(side), stay('plaza', 1), stay('plaza', 2)]) })
    })

    it('should drop the pair', async () => {
      assert.deepEqual((await compare(1))!.pairs[0]!.dropped, ['the scene at plaza was deployed again between the two'])
    })
  })

  describe('and the launches of a pair had other settings', () => {
    beforeEach(() => {
      answer = (side) => ({ record: leaves(1, { settings: { gpu: side, view: { width: 1, height: 1, pixelRatio: 1 }, headless: false, holdSeconds: null } }) })
    })

    it('should drop the pair', async () => {
      assert.deepEqual((await compare(1))!.pairs[0]!.dropped, ['GPU: base / change'])
    })
  })

  describe('and a folder is built again meanwhile', () => {
    beforeEach(() => {
      const built = (engine: string): RunRecord => leaves(1, { client: { ...leaves(1).client, engine } })
      answer = (side, pair) => ({ record: built(side === 'change' && pair === 2 ? 'new' : side) })
    })

    it('should fail, since its launches are no longer of one build', async () => {
      await assert.rejects(compare(6), /the change's folder got another build while it was compared/)
    })
  })

  describe('and no pair counts', () => {
    beforeEach(() => {
      answer = () => ({ error: new Error('no lobby') })
    })

    it('should end after half as many pairs again', async () => {
      const { pairs: ran, ended, verdict } = (await compare(6))!
      assert.deepEqual([ran.length, ended, verdict], [9, '9 pairs did not count', 'none'])
    })
  })

  describe('and dcl.dev refuses a file', () => {
    beforeEach(() => {
      const refused = { record: leaves(1, { error: 'refused' }), error: new RefusedError('https://dcl.example/a') }
      answer = (_, pair) => (pair === 2 ? refused : { record: leaves(1) })
    })

    it('should end at once, since every later launch would ask for it too', async () => {
      const { pairs: ran, ended } = (await compare(6))!
      assert.deepEqual([ran.length, ended, launches.length], [2, 'dcl.dev refused a file', 3])
    })
  })
})

describe('when a comparison is written', () => {
  it('should give the size and the interval of a verdict', () => {
    assert.match(comparedLines(judge('engineLeft', pairs(1, 2, 3, 4, 5, 6), fine)).join('\n'), /^MORE with the change: \+3\.5 MiB, \+1\.0 to \+6\.0 MiB \(97 % interval\)\.$/m)
  })

  it('should put launches of the change that failed before a verdict that knows nothing of them', () => {
    const launches: Launches = { base: { made: 9, failed: 0 }, change: { made: 9, failed: 3 } }
    assert.match(comparedLines(judge('engineLeft', pairs(-1, -2, -3, -4, -5, -6), launches)).join('\n'), /^THE CHANGE FAILS MORE: 3 of its 9 launches failed, and 0 of the base's 9\..*\nLESS with the change/m)
  })

  it('should say nothing of launches when the base failed as often', () => {
    const launches: Launches = { base: { made: 9, failed: 3 }, change: { made: 9, failed: 3 } }
    assert.doesNotMatch(comparedLines(judge('engineLeft', pairs(1), launches)).join('\n'), /FAILS/)
  })

  it('should never call an interval that holds zero no difference', () => {
    const text = comparedLines(judge('engineLeft', pairs(1, 2, 3, 4, 5, -6), fine)).join('\n')
    assert.match(text, /^NO VERDICT: \+2\.5 MiB, -6\.0 to \+5\.0 MiB/m)
    assert.match(text, /A difference of that size can still be there/)
  })

  it('should say how many pairs a verdict takes', () => {
    assert.match(comparedLines(judge('engineLeft', pairs(1), fine)).join('\n'), /NO VERDICT: a verdict takes six pairs that count, and there is 1\./)
  })

  it('should list the pairs that did not count', () => {
    const dropped: Pair = { first: 'change', values: { change: 2 }, dropped: ['base: it failed: no lobby'] }
    assert.match(comparedLines(judge('engineLeft', [...pairs(1), dropped], fine, 'dcl.dev refused a file')).join('\n'), /It ended early: dcl\.dev refused a file\.\n1 of 2 pairs did not count:\n {2}pair 2, base: it failed: no lobby$/)
    assert.equal(pairLine(dropped, 2), '  pair 2: base -, change 2.0, does not count: base: it failed: no lobby')
  })
})
