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
  it('should draw a line for each run and each measure, one colour for a build', () => {
    const other = record({ client: { ...record().client, engine: 'fedcba0987654321' } })
    const page = reportPage([{ name: 'one', record: record() }, { name: 'two', record: record() }, { name: 'three', record: other }])
    assert.deepEqual([...page.matchAll(/<polyline class="run (s\d)"/g)].map(([, color]) => color), ['s1', 's1', 's2', 's1', 's1', 's2'])
    assert.match(page, /build aaaaaaa 123456/)
    assert.match(page, /build aaaaaaa fedcba/)
  })

  it('should not let a word of a run become part of the page', () => {
    const page = reportPage([{ name: HOSTILE, record: record({ scenario: HOSTILE, error: HOSTILE, notes: [HOSTILE], invalid: [HOSTILE], phases: [phase(HOSTILE, { engineMiB: 1 }), phase(HOSTILE, { engineMiB: 2 })] }) }])
    assert.doesNotMatch(page, /<img/)
    assert.equal(page.match(/<\/script>/g)?.length, 1)
  })

  it('should load nothing from anywhere', () => {
    const page = reportPage([{ name: 'one', record: record() }])
    assert.match(page, /default-src 'none'/)
    assert.doesNotMatch(page, /https?:|src=|@import|url\(/)
  })

  it('should show a run that came back to no place without a chart', () => {
    const page = reportPage([{ name: 'one', record: record({ phases: [phase('at plaza', { engineMiB: 430 })] }) }])
    assert.doesNotMatch(page, /<svg|Memory from visit/)
    assert.match(page, /<td class="n">430<\/td>/)
  })

  it('should leave a gap for a visit that was not read', () => {
    const phases = [400, null, 440].map((engineMiB) => phase('at plaza', { engineMiB }))
    const page = reportPage([{ name: 'one', record: record({ phases }) }])
    assert.equal(page.match(/<circle/g)?.length, 2)
    assert.match(page, /It was not read\./)
  })

  it('should say what else than the build differs, and what a run is no measure of', () => {
    const small = record({ settings: { ...record().settings, view: { width: 900, height: 513, pixelRatio: 2 } }, invalid: ['the scene moved'] })
    const page = reportPage([{ name: 'one', record: record() }, { name: 'two', record: small }])
    assert.match(page, /page size: 1280x713 at 2 \/ 900x513 at 2/)
    assert.match(page, /<strong>Not comparable<\/strong> two: the scene moved/)
  })

  it('should refuse more builds than it has colours for', () => {
    const runs = Array.from({ length: 9 }, (_, i) => ({ name: `${i}`, record: record({ client: { ...record().client, engine: `${i}23456` } }) }))
    assert.throws(() => reportPage(runs), /9 builds; a page shows 8 at most/)
  })
})

describe('when a scale is made', () => {
  it('should cover the values in round steps', () => {
    assert.deepEqual(ticks(438, 608), [400, 450, 500, 550, 600, 650])
  })

  it('should have a height for one value', () => {
    const scale = ticks(500, 500)
    assert.ok(scale.length >= 2 && scale[0]! <= 500 && scale.at(-1)! > 500, scale.join())
  })
})

describe('when a build is named', () => {
  it('should tell the live page, which has no digest', () => {
    const { engine: _, ...client } = record().client
    assert.equal(buildOf(record({ client: { ...client, target: 'deployed' } })), 'live page aaaaaaa')
  })
})

describe('when runs are set side by side', () => {
  it('should find no difference in two builds run alike', () => {
    assert.deepEqual(differences([record(), record({ client: { ...record().client, engine: 'other', version: 'other' } })]), [])
  })

  it('should tell a first visit by its downloads', () => {
    const [cold, warm] = [[989, 292], [43, 1094]].map(([filesDownloaded, filesCached]) => record({ phases: [phase('enter plaza', { filesDownloaded: filesDownloaded!, filesCached: filesCached! })] }))
    assert.deepEqual([isCold(cold!), isCold(warm!), isCold(record())], [true, false, false])
    assert.deepEqual(differences([cold!, warm!]), ['first visit: yes / no'])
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
