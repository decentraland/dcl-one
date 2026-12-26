// What the probes make of the engine's replies.
import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'
import { FakeConsole } from '../../driver/console.ts'
import { Explorer } from '../../driver/explorer.ts'
import type { Probe } from '../../profile/measure.ts'
import { connectionProbe, downloadsProbe, engineProbe, memoryProbes, sceneFiles } from '../../profile/probes.ts'

describe('when a phase is read as a whole', () => {
  let read: Record<string, number | null>
  let notes: string[]

  beforeEach(async () => {
    notes = []
    const avatars = ['player', 'otherPlayer', 'scene', 'otherPlayer'].map((kind) => ({ kind }))
    const console_ = new FakeConsole({
      performance_state: JSON.stringify({ fps: 60, engineMemoryMiB: 400, entityCount: 9, sampling: { status: 'sampling' }, snapshot: null, cpuFrameTimes: null }),
      connectivity_state: JSON.stringify({ connectionLost: true, rooms: [] }),
      pulse_state: JSON.stringify({ state: 'connected', authenticated: true }),
      content_request_state: JSON.stringify({ success: 0, cached: 0, failed: 0, bytes: 0 }),
      bevy_variants: JSON.stringify({ loadsByKind: null }),
      texture_cache_state: JSON.stringify({ count: 3, bytes: 5 * 1024 ** 2 }),
      avatar_state: JSON.stringify(avatars),
      live_scenes: 'Genesis Plaza [bafyscene]'
    })
    read = {}
    for (const probe of memoryProbes({ explorer: new Explorer(console_), processes: async () => [] }, (note) => notes.push(note))) {
      await probe.begin?.()
      Object.assign(read, await probe.sample?.(), await probe.end?.())
    }
  })

  it('should count the other players, and no avatar of a scene', () => {
    assert.equal(read.players, 2)
  })

  it('should give the textures in MiB', () => {
    assert.deepEqual([read.textures, read.textureMiB], [3, 5])
  })

  it('should count a lost connection', () => {
    assert.equal(read.disconnectedReads, 1)
  })

  it('should find every name it looks for', () => {
    assert.deepEqual(notes.filter((note) => note.includes('do not match')), [])
  })
})

describe("when the engine's frames are read", () => {
  let takenAt: number | null
  let p50: number
  let status: 'sampling' | 'paused'
  let hiccups: number
  let probe: Probe
  let notes: string[]
  /** What the engine answers, by the name of its field. */
  let engine: Record<string, unknown>

  beforeEach(() => {
    takenAt = null
    p50 = 1
    status = 'sampling'
    hiccups = 0
    notes = []
    engine = { fps: 60, engineMemoryMiB: 400, entityCount: 9 }
    const performance_state = (): string =>
      JSON.stringify({
        ...engine,
        sampling: { status, pausedReason: null },
        snapshot: takenAt === null ? null : { takenAtRealSeconds: takenAt, durationSeconds: 15 },
        cpuFrameTimes: takenAt === null ? null : { p50Ms: p50, p95Ms: p50 * 2, maxMs: p50 * 10, framesOverHiccupThresholdCount: hiccups, hiccupThresholdMs: 50 }
      })
    probe = engineProbe(new Explorer(new FakeConsole({ performance_state })), (note) => notes.push(note))
  })

  const window = async (at: number, ms: number, slow = 0): Promise<void> => {
    takenAt = at
    p50 = ms
    hiccups = slow
    await probe.sample!()
    await probe.sample!()
  }

  it('should leave out the window that began before the phase', async () => {
    await window(10, 99)
    await probe.begin!()
    await window(25, 50, 9)
    await window(40, 16)
    await window(55, 18)
    assert.deepEqual(await probe.end!(), { frameP50Ms: 17, frameP95Ms: 34, frameMaxMs: 180, hiccups: 0, hiccupMs: 50, frameSeconds: 30 })
  })

  it('should add up the freezes of every window and keep the worst frame', async () => {
    await probe.begin!()
    await window(10, 10)
    await window(25, 40, 1)
    await window(40, 16)
    await window(55, 16, 2)
    await window(70, 16)
    const { hiccups: all, frameMaxMs, frameSeconds } = await probe.end!()
    assert.deepEqual([all, frameMaxMs, frameSeconds], [3, 400, 60])
  })

  it('should say which field the engine does not have, not read it as nothing', async () => {
    engine = { fps: 60, engineMemoryMB: 400, entityCount: null }
    assert.deepEqual(await probe.sample!(), { engineMiB: null, entities: null, fps: 60 })
    assert.deepEqual(notes, ['/performance_state has no engineMemoryMiB, so this tool and this engine do not match'])
  })

  it('should leave it out too when another ended just before the phase', async () => {
    await window(10, 99)
    takenAt = 25
    await probe.begin!()
    await window(25, 99)
    await window(40, 99)
    await window(55, 18)
    assert.equal((await probe.end!()).frameP50Ms, 18)
  })

  it('should give no frame times without a whole window', async () => {
    await window(10, 99)
    await probe.begin!()
    await window(10, 99)
    await window(25, 50)
    assert.deepEqual(await probe.end!(), { frameP50Ms: null, frameP95Ms: null, frameMaxMs: null, hiccups: null, hiccupMs: null, frameSeconds: null })
  })

  it('should give no frame rate while the engine does not count frames', async () => {
    status = 'paused'
    assert.deepEqual(await probe.sample!(), { engineMiB: 400, entities: 9, fps: null })
  })
})

describe('when downloads are counted', () => {
  it('should give none for a count the engine calls something else, and say so', async () => {
    const notes: string[] = []
    const probe = downloadsProbe(new Explorer(new FakeConsole({ content_request_state: JSON.stringify({ ok: 10, cached: 5, failed: 1, bytes: 0 }), bevy_variants: JSON.stringify({ loadsByKind: 'scenes=3' }) })), (note) => notes.push(note))
    await probe.begin!()
    assert.deepEqual(await probe.end!(), { filesDownloaded: null, filesCached: 0, filesFailed: 0, downloadedMiB: 0, sceneFiles: null, sceneFilesConverted: null })
    assert.deepEqual([...new Set(notes)].length, 2)
  })

  it("should count the phase's own", async () => {
    let state = { success: 10, cached: 5, failed: 1, bytes: 0 }
    let loadsByKind = 'scene: 2 of 8\nemote: 1 of 4'
    const probe = downloadsProbe(new Explorer(new FakeConsole({ content_request_state: () => JSON.stringify(state), bevy_variants: () => JSON.stringify({ loadsByKind }) })))
    await probe.begin!()
    state = { success: 14, cached: 25, failed: 1, bytes: 3 * 1024 ** 2 }
    loadsByKind = 'scene: 5 of 28\nemote: 1 of 4'
    assert.deepEqual(await probe.end!(), { filesDownloaded: 4, filesCached: 20, filesFailed: 0, downloadedMiB: 3, sceneFiles: 20, sceneFilesConverted: 3 })
  })

  it('should read a client that loaded nothing yet', () => {
    assert.deepEqual(sceneFiles(null), { files: 0, converted: 0 })
  })
})

describe('when the connection is watched', () => {
  it('should count a lost room, not one still connecting', async () => {
    let room = 'connecting'
    const probe = connectionProbe(new Explorer(new FakeConsole({ connectivity_state: () => JSON.stringify({ connectionLost: false, rooms: [{ scope: 'scene', state: room }] }) })))
    await probe.begin!()
    await probe.sample!()
    room = 'reconnecting'
    await probe.sample!()
    room = 'connected'
    await probe.sample!()
    assert.deepEqual(await probe.end!(), { disconnectedReads: 1 })
  })
})
