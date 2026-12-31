// The results page, from records alone.
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import type { Phase } from '../../driver/run-scenario.ts'
import { html } from '../../profile/html.ts'
import { differences, isCold, readRecord, type RunRecord } from '../../profile/record.ts'
import { buildOf, reportPage, ticks } from '../../profile/report.ts'

const HOSTILE = `</script><img src=x onerror="alert('1')">`

function phase(name: string, values: Record<string, number | null>, more: Partial<Phase> = {}): Phase {
  return { name, startMs: 0, durationMs: 1_000, heldMs: 10_000, marks: {}, readings: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value, peak: value }])), ...more }
}

function record(more: Partial<RunRecord> = {}): RunRecord {
  return {
    schema: 1,
    kind: 'measure',
    scenario: 'tour',
    params: { visits: '6' },
    startedAt: '2026-12-23T09:00:00.000Z',
    settings: { gpu: 'Fake GPU', view: { width: 1280, height: 713, pixelRatio: 2 }, headless: false, holdSeconds: null },
    client: { target: 'app', version: `bevy-web-${'a'.repeat(40)}`, optimized: true, versionChecked: true, browser: 'Chrome/159', convertedAssets: null, featureFlags: 'service', guest: 'reused', engine: '1234567890abcdef' },
    machine: { os: 'os 1', arch: 'arm64', cpu: 'Fake CPU', cores: 8, memoryGiB: 16, node: 'v24' },
    load: { before: 0.1, after: 0.2 },
    phases: [400, 430, 440, 445, 450].map((engineMiB) => phase('at plaza', { engineMiB, rendererMiB: engineMiB * 4 })),
    invalid: [],
    notes: [],
    ...more
  }
}

describe('when text is put into HTML', () => {
  it('should escape it, and keep what is HTML already', () => {
    assert.equal(html`<b title="${'"'}">${'<i>'}${html`<u>${'&'}</u>`}</b>`.text, '<b title="&quot;">&lt;i&gt;<u>&amp;</u></b>')
  })

  it('should leave out what is not there', () => {
    assert.equal(html`${null}${undefined}${false}${0}${['a', html`<br>`]}`.text, '0a<br>')
  })
})

describe('when runs are put on a page', () => {
  let page: string

  describe('and two are of one build and one of another', () => {
    beforeEach(() => {
      const other = record({ client: { ...record().client, engine: 'fedcba0987654321' } })
      page = reportPage([{ name: 'one', record: record() }, { name: 'two', record: record() }, { name: 'three', record: other }])
    })

    it('should draw a line for each run and each measure, one colour for a build', () => {
      assert.deepEqual([...page.matchAll(/<polyline class="run (s\d)"/g)].map(([, color]) => color), ['s1', 's1', 's2', 's1', 's1', 's2'])
    })

    it('should name both builds', () => {
      assert.match(page, /build aaaaaaa 123456/)
      assert.match(page, /build aaaaaaa fedcba/)
    })

    it('should load nothing from anywhere', () => {
      assert.match(page, /default-src 'none'/)
      assert.doesNotMatch(page, /https?:|src=|@import|url\(/)
    })
  })

  describe('and its memory grows', () => {
    beforeEach(() => {
      const phases = [400, 430, 440, 450, 460].map((engineMiB, visit) => phase('at plaza', { engineMiB, rendererMiB: 2_000 + visit }))
      page = reportPage([{ name: 'one', record: record({ phases }) }])
    })

    it('should draw more memory higher up', () => {
      const [, points] = /<polyline class="run s1" points="([^"]+)"/.exec(page)!
      const heights = points!.split(' ').map((point) => Number(point.split(',')[1]))
      assert.deepEqual(heights, [...heights].sort((a, b) => b - a))
      assert.notEqual(heights[0], heights[4])
    })

    it("should tell what a visit adds, then all of it, the engine's before the page's", () => {
      assert.match(page, /<td class="n">\+10\.0 \(\+20\.0 over 3\)<\/td><td class="n">\+1\.0 \(\+2\.0 over 3\)<\/td>/)
    })
  })

  describe('and every word of one is hostile', () => {
    beforeEach(() => {
      const phases = [phase(HOSTILE, { engineMiB: 1 }), phase(HOSTILE, { engineMiB: 2 })]
      page = reportPage([{ name: HOSTILE, record: record({ scenario: HOSTILE, error: HOSTILE, notes: [HOSTILE], invalid: [HOSTILE], phases }) }])
    })

    it('should not let it become part of the page', () => {
      assert.doesNotMatch(page, /<img/)
      assert.equal(page.match(/<\/script>/g)?.length, 1)
    })
  })

  describe('and one came back to no place', () => {
    beforeEach(() => {
      page = reportPage([{ name: 'one', record: record({ phases: [phase('at plaza', { engineMiB: 430 })] }) }])
    })

    it('should show it without a chart', () => {
      assert.doesNotMatch(page, /<svg|Memory from visit/)
      assert.match(page, /<td class="n">430<\/td>/)
    })
  })

  describe('and a visit was not read', () => {
    beforeEach(() => {
      page = reportPage([{ name: 'one', record: record({ phases: [400, null, 440].map((engineMiB) => phase('at plaza', { engineMiB })) }) }])
    })

    it('should leave a gap for it, and say so', () => {
      assert.equal(page.match(/<circle/g)?.length, 2)
      assert.match(page, /It was not read\./)
    })
  })

  describe('and one had a smaller window and a scene that moved', () => {
    beforeEach(() => {
      const small = record({ settings: { ...record().settings, view: { width: 900, height: 513, pixelRatio: 2 } }, invalid: ['the scene moved'] })
      page = reportPage([{ name: 'one', record: record() }, { name: 'two', record: small }])
    })

    it('should say what else than the build differs', () => {
      assert.match(page, /page size: 1280x713 at 2 \/ 900x513 at 2/)
    })

    it('should say which run is no measure', () => {
      assert.match(page, /<strong>Not comparable<\/strong> two: the scene moved/)
    })
  })

  describe('and there are more builds than colours', () => {
    let runs: Parameters<typeof reportPage>[0]

    beforeEach(() => {
      runs = Array.from({ length: 9 }, (_, i) => ({ name: `${i}`, record: record({ client: { ...record().client, engine: `${i}23456` } }) }))
    })

    it('should refuse them', () => {
      assert.throws(() => reportPage(runs), /9 builds; a page shows 8 at most/)
    })
  })
})

describe('when a scale is made', () => {
  it('should cover the values in round steps', () => {
    assert.deepEqual(ticks(438, 608), [400, 450, 500, 550, 600, 650])
  })

  describe('and there is one value', () => {
    let scale: number[]

    beforeEach(() => {
      scale = ticks(500, 500)
    })

    it('should still have a height', () => {
      assert.ok(scale.length >= 2 && scale[0]! <= 500 && scale.at(-1)! > 500, scale.join())
    })
  })
})

describe('when a build is named', () => {
  let live: RunRecord

  beforeEach(() => {
    const { engine: _, ...client } = record().client
    live = record({ client: { ...client, target: 'deployed' } })
  })

  it('should tell the live page, which has no digest', () => {
    assert.equal(buildOf(live), 'live page aaaaaaa')
  })
})

describe('when runs are set side by side', () => {
  describe('and only their build differs', () => {
    let runs: RunRecord[]

    beforeEach(() => {
      runs = [record(), record({ client: { ...record().client, engine: 'other', version: 'other' } })]
    })

    it('should find no other difference', () => {
      assert.deepEqual(differences(runs), [])
    })
  })

  describe('and one downloaded most of its files', () => {
    let cold: RunRecord
    let warm: RunRecord

    beforeEach(() => {
      cold = record({ phases: [phase('enter plaza', { filesDownloaded: 989, filesCached: 292 })] })
      warm = record({ phases: [phase('enter plaza', { filesDownloaded: 43, filesCached: 1094 })] })
    })

    it('should tell that one as a first visit', () => {
      assert.deepEqual([isCold(cold), isCold(warm), isCold(record())], [true, false, false])
    })

    it('should tell the difference', () => {
      assert.deepEqual(differences([cold, warm]), ['first visit: yes / no'])
    })
  })
})

describe('when a results folder is read', () => {
  let folder: string

  beforeEach(async () => {
    folder = await mkdtemp(path.join(tmpdir(), 'record-test-'))
  })

  afterEach(() => rm(folder, { recursive: true, force: true }))

  it('should give what a run wrote', async () => {
    await writeFile(path.join(folder, 'run.json'), JSON.stringify(record()))
    assert.deepEqual(await readRecord(folder), record())
  })

  for (const [what, content, says] of [
    ['holds none', undefined, /holds no results/],
    ['holds a broken one', '{', /holds no results/],
    ['another version wrote', JSON.stringify({ schema: 2 }), /schema 2, not 1/],
    ['a check left', JSON.stringify({ schema: 1, kind: 'check' }), /is a check/]
  ] as const) {
    it(`should refuse a folder that ${what}`, async () => {
      if (content !== undefined) await writeFile(path.join(folder, 'run.json'), content)
      await assert.rejects(readRecord(folder), says)
    })
  }
})
