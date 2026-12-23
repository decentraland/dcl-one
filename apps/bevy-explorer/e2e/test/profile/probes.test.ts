// What the probes make of the engine's replies.
import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'
import { FakeConsole } from '../../driver/console.ts'
import { Explorer } from '../../driver/explorer.ts'
import type { Probe } from '../../profile/measure.ts'
import { connectionProbe, downloadsProbe, engineProbe, sceneFiles } from '../../profile/probes.ts'

describe("when the engine's frames are read", () => {
  let takenAt: number | null
  let p50: number
  let status: 'sampling' | 'paused'
  let probe: Probe

  beforeEach(() => {
    takenAt = null
    p50 = 1
    status = 'sampling'
    probe = engineProbe(
      new Explorer(
        new FakeConsole({
          performance_state: () =>
            JSON.stringify({
              fps: 60,
              engineMemoryMiB: 400,
              entityCount: 9,
              sampling: { status, pausedReason: null },
              snapshot: takenAt === null ? null : { takenAtRealSeconds: takenAt },
              cpuFrameTimes: takenAt === null ? null : { p50Ms: p50, p95Ms: p50 * 2, framesOverHiccupThresholdCount: 3 }
            })
        })
      )
    )
  })

  const window = async (at: number, ms: number): Promise<void> => {
    takenAt = at
    p50 = ms
    await probe.sample!()
    await probe.sample!()
  }

  it('should leave out the window that began before the phase', async () => {
    await window(10, 99)
    await probe.begin!()
    await window(25, 50)
    await window(40, 16)
    await window(55, 18)
    assert.deepEqual(await probe.end!(), { frameP50Ms: 17, frameP95Ms: 34, hiccups: 3 })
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
    assert.deepEqual(await probe.end!(), { frameP50Ms: null, frameP95Ms: null, hiccups: null })
  })

  it('should give no frame rate while the engine does not count frames', async () => {
    status = 'paused'
    assert.deepEqual(await probe.sample!(), { engineMiB: 400, entities: 9, fps: null })
  })
})

describe('when downloads are counted', () => {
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
