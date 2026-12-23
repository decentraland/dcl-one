// The run's record and what it says in text.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, hostname, tmpdir, userInfo } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import type { Phase } from '../../driver/run-scenario.ts'
import { differences, engineDigest, invalidity, isCold, machine, makeRecord, type RunRecord } from '../../profile/record.ts'
import { growthLines, summary } from '../../profile/summary.ts'

type Values = Record<string, number | null>

function phase(name: string, values: Values = {}, more: Partial<Phase> = {}): Phase {
  return { name, startMs: 0, durationMs: 1_000, marks: {}, readings: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value, peak: value }])), ...more }
}

const visits = (name: string, ...engine: number[]): Phase[] => engine.map((engineMiB) => phase(name, { engineMiB }, { heldMs: 10_000 }))

const SETTINGS: RunRecord['settings'] = { gpu: 'Fake GPU', view: { width: 1280, height: 700, pixelRatio: 2 }, headless: false, holdSeconds: null }

function record(phases: Phase[], more: Partial<RunRecord> = {}): RunRecord {
  return { ...makeRecord({ kind: 'measure', scenario: 'x', params: {}, startedAt: '', settings: SETTINGS, notes: [], client: {} as RunRecord['client'], machine: machine(), load: { before: 0.2, after: 0.3 }, phases }), ...more }
}

describe('when a run is judged comparable', () => {
  it('should be, while the world stayed the same', () => {
    assert.deepEqual(invalidity([phase('enter plaza', {}, { scene: 'a' }), phase('to mall', {}, { scene: 'b' }), phase('to plaza', { disconnectedReads: 0 }, { scene: 'a' })]), [])
  })

  it('should not be when a scene was deployed again', () => {
    assert.deepEqual(invalidity([phase('enter plaza', {}, { scene: 'a' }), phase('to plaza', {}, { scene: 'c' })]), ['the scene at plaza was deployed again during the run'])
  })

  it('should not be when the connection was lost', () => {
    assert.deepEqual(invalidity([phase('at plaza', { disconnectedReads: 2 }), phase('at plaza', { disconnectedReads: 1 })]), ['the connection was lost in: at plaza'])
  })

  it('should not be when many files failed, though a few always do', () => {
    assert.deepEqual(invalidity([phase('enter plaza', { filesDownloaded: 40, filesCached: 960, filesFailed: 22 })]), [])
    assert.deepEqual(invalidity([phase('enter plaza', { filesDownloaded: 40, filesCached: 60, filesFailed: 22 })]), ['22 files could not be loaded'])
  })
})

describe('when a record is made', () => {
  it('should not name the machine, its user or a folder of theirs', () => {
    const text = JSON.stringify(record([phase('at plaza', { engineMiB: 400 })]))
    for (const name of [hostname(), userInfo().username, homedir()]) assert.ok(!text.includes(name), name)
  })
})

describe('when files were downloaded', () => {
  for (const [filesDownloaded, cold] of [[19, false], [25, true]] as const) {
    it(`should ${cold ? '' : 'not '}call it a first visit with ${filesDownloaded} of 100`, () => {
      assert.equal(isCold(record([phase('at plaza', { filesDownloaded, filesCached: 100 - filesDownloaded })])), cold)
    })
  }
})

describe('when records are set side by side', () => {
  const built = (optimized: boolean | null): RunRecord => record([phase('at plaza')], { client: { optimized } as RunRecord['client'] })

  it('should tell an optimized build from one that is not', () => {
    assert.deepEqual(differences([built(true), built(false)]), ['optimized: yes / no'])
  })

  for (const [what, more, told] of [
    ['its parameters', { params: { visits: '5' } }, 'parameters:  / visits=5'],
    ['how long it held', { settings: { ...SETTINGS, holdSeconds: 5 } }, "seconds held: the scenario's / 5"],
    ['the browser', { client: { optimized: null, browser: 'Chrome/160' } as RunRecord['client'] }, 'browser: Chrome/159 / Chrome/160']
  ] as const) {
    it(`should tell runs apart by ${what}`, () => {
      const plain = { client: { optimized: null, browser: 'Chrome/159' } as RunRecord['client'] }
      assert.deepEqual(differences([record([], plain), record([], { ...plain, ...more })]), [told])
    })
  }

  it('should not take a folder that does not say for a difference', () => {
    assert.deepEqual(differences([built(true), built(null), built(true)]), [])
  })
})

describe('when a record is told in text', () => {
  it('should tell growth for what was visited often enough, and never call it a leak', () => {
    const lines = growthLines([...visits('at plaza', 400, 430, 440, 445, 450, 455), ...visits('at mall', 300, 310)])
    assert.deepEqual(lines, ['  at plaza, engine: 400 → 430 → 440 → 445 → 450 → 455 MiB; after 2 visits +15.0 over 4, +5.0 a visit'])
  })

  it('should leave a visit that failed out of the growth', () => {
    const [failed] = visits('at plaza', 9_000)
    const lines = growthLines([...visits('at plaza', 400, 430, 440, 445, 450), { ...failed!, error: 'the page crashed' }])
    assert.deepEqual(lines, ['  at plaza, engine: 400 → 430 → 440 → 445 → 450 MiB; after 2 visits +10.0 over 3, +5.0 a visit'])
  })

  it('should tell what was not read, and how the page was drawn', () => {
    const lines = summary(record([], { notes: ['the system did not answer'], settings: { ...SETTINGS, headless: true } }))
    assert.ok(lines.includes('Not read: the system did not answer.'))
    assert.ok(lines.includes('Drawn at 1280x700, pixel ratio 2, without a window, by Fake GPU.'))
  })

  it('should show what was not read as a dash', () => {
    const [, row] = summary(record([phase('at plaza', { engineMiB: 430, rendererMiB: null })]))
    assert.match(row!, /at plaza +1\.0 s +430 +430 +- +- /)
  })

  it('should tell what was held on the GPU once it was counted', () => {
    const lines = summary(record([phase('at plaza', { gpuBuffers: 3994, gpuBufferMiB: 101.3, gpuTextures: 1952, gpuTextureMiB: null, gpuBindGroups: 2664, gpuPipelines: 210 })]))
    const row = lines[lines.indexOf('Held on the GPU as each phase ended:') + 2]
    assert.match(row!, /at plaza +3,994 +101 +1,952 +- +2,664 +210$/)
  })

  it('should say nothing of the GPU when it was not counted', () => {
    assert.ok(!summary(record([phase('at plaza', { engineMiB: 430 })])).some((line) => line.startsWith('Held on the GPU')))
  })

  it('should say why there are no frame times', () => {
    assert.ok(summary(record([phase('at plaza', { frameP50Ms: null })])).some((line) => line.startsWith('No frame times')))
  })

  it('should say loudly that a run is not comparable', () => {
    assert.ok(summary(record([], { invalid: ['the scene moved'] })).includes('NOT COMPARABLE: the scene moved.'))
  })
})

describe("when a build's engine is identified", () => {
  let folder: string

  beforeEach(async () => {
    folder = await mkdtemp(path.join(tmpdir(), 'digest-test-'))
    await mkdir(path.join(folder, 'engine', 'pkg'), { recursive: true })
    for (const file of ['engine/engine.js', 'engine/pkg/webgpu_build.js', 'engine/pkg/webgpu_build_bg.wasm']) await writeFile(path.join(folder, file), file)
  })

  afterEach(() => rm(folder, { recursive: true, force: true }))

  it('should tell two builds of one revision apart', async () => {
    let before = await engineDigest(folder)
    for (const file of ['engine/engine.js', 'engine/pkg/webgpu_build_bg.wasm']) {
      await writeFile(path.join(folder, file), 'changed')
      const after = await engineDigest(folder)
      assert.notEqual(after, before, file)
      before = after
    }
  })
})
