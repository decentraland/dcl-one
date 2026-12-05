// Synthetic input showcase, S12 audio (`MCP_SHOWCASE.md`: S12, steps 1 to 6). Three AudioSource
// emitters stand at three distances from the stand mark: a global LOOP playing from the start, a
// SPATIAL loop a click toggles, and a ONE-SHOT a click plays once.
//
// No console line reads an AudioSource: `/media_state` lists video players and audio streams only.
// So the steps run through the scene's own channels, its `[S12-AUDIO]` lines and its readout, and
// `/media_state` stands for the part it covers: no stream or video of this scene, and which scene
// is under the player. The client writes no AudioEvent for an AudioSource, so the scene's
// `media state ->` and `ONE-SHOT finished` lines have no source here.
//
// | Scenario                                                        | Script step | Console lines                                   |
// | the stand mark reads the loop playing and no stream or video    | 1, part     | `/inspect_component TextShape`, `/media_state`  |
// | the audio listing names each emitter nearest first              | 1           | todo: no AudioSource reading                    |
// | a filter to what plays lists the loop alone                     | 2           | todo: no AudioSource reading                    |
// | a click on SPATIAL turns its loop on                            | 3           | `/click_entity`                                 |
// | the client reports the spatial loop loading and playing         | 3, part     | todo: no AudioEvent for an AudioSource          |
// | a click on ONE-SHOT plays it once                               | 4           | `/click_entity`                                 |
// | the one-shot logs its finish                                    | 4, part     | todo: a finished AudioSource sends no event     |
// | a second click on SPATIAL turns its loop off                    | 5           | `/click_entity`                                 |
// | off the parcel the scene is no longer the one under the player  | 6           | `/move_player_to`, `/media_state`               |
import assert from 'node:assert/strict'
import { spec, until } from '../../driver/index.ts'
import type { Explorer } from '../../driver/explorer.ts'
import { approach, assertHit, board, entityId, mark, resetStations, SceneLog, SHOWCASE_SESSION, STATION_TIMEOUT_MS, world, type Vec3 } from './showcase.ts'

const scenario = spec(import.meta.url)
const options = { session: SHOWCASE_SESSION, timeoutMs: STATION_TIMEOUT_MS }

/** The S12 readout (`refresh` in `s12_audio.ts`). */
interface S12Board {
  loopPlaying: boolean
  spatialOn: boolean
  toggles: number
  plays: number
  finished: number
}

const S12_BOARD = /LOOP \(global, 0\.5\): (playing|stopped)\nSPATIAL \(0\.8\): (ON|off) {2}toggles: (\d+)\nONE-SHOT \(1\.0\): plays (\d+) {2}finished (\d+)/

async function s12Board(explorer: Explorer): Promise<S12Board> {
  const text = await board(explorer, await entityId(explorer, 'S12 readout'))
  const found = S12_BOARD.exec(text)
  assert.ok(found, `the S12 readout should show the three emitters: ${JSON.stringify(text)}`)
  return {
    loopPlaying: found[1] === 'playing',
    spatialOn: found[2] === 'ON',
    toggles: Number(found[3]),
    plays: Number(found[4]),
    finished: Number(found[5])
  }
}

function boardWhen(explorer: Explorer, done: (read: S12Board) => boolean, what: string): Promise<S12Board> {
  return until(() => s12Board(explorer), done, { timeoutMs: 5000, intervalMs: 250, what: `the S12 readout to show ${what}` })
}

/** The `/media_state` fields this station reads (`crates/av/src/debug_panel.rs`): the scene under
 *  the player, and its video players and audio streams. */
interface MediaHere {
  scene: string | null
  parcelVideo: number
  parcelAudio: number
}

async function mediaHere(explorer: Explorer): Promise<MediaHere> {
  return explorer.json<MediaHere>('/media_state')
}

/** The stand mark, first person: the ONE-SHOT box is 1.5 m off, close enough for the avatar to be
 *  in a third-person aim. */
async function standAt(explorer: Explorer, lookAt: Vec3): Promise<void> {
  await explorer.setCameraMode('first_person')
  await approach(explorer, await mark(explorer, 'S12 stand mark'), lookAt)
}

const SPATIAL_AT = world(18.5, 1, 31)
const ONE_SHOT_AT = world(16, 1, 28.5)

scenario('S12 the stand mark reads the loop playing and no stream or video', async ({ explorer }) => {
  await resetStations(explorer)
  await standAt(explorer, ONE_SHOT_AT)
  // the reset restores the start: LOOP playing, SPATIAL off, the one-shot idle, counters zeroed
  await boardWhen(
    explorer,
    (read) => read.loopPlaying && !read.spatialOn && read.toggles === 0 && read.plays === 0 && read.finished === 0,
    'the loop playing and the rest at rest'
  )
  const media = await mediaHere(explorer)
  assert.equal(typeof media.scene, 'string', 'the showcase should be the scene under the player')
  assert.equal(media.parcelVideo, 0, 'the scene has no video player')
  assert.equal(media.parcelAudio, 0, 'the scene has no audio stream')
}, options)

scenario('S12 the audio listing names each emitter nearest first', async () => {}, {
  ...options,
  todo: 'no console line reads a scene\'s AudioSource emitters (get_audio_state): /media_state lists video players and audio streams only'
})

scenario('S12 a filter to what plays lists the loop alone', async () => {}, {
  ...options,
  todo: 'no console line reads a scene\'s AudioSource emitters, so there is no listing to filter to what plays'
})

scenario('S12 a click on SPATIAL turns its loop on', async ({ explorer }) => {
  const spatial = await entityId(explorer, 'S12 SPATIAL emitter')
  // a 4.7 m clear line past the ONE-SHOT box
  await standAt(explorer, SPATIAL_AT)
  const before = await s12Board(explorer)
  assert.equal(before.spatialOn, false, 'SPATIAL should start off')
  const log = new SceneLog(explorer)
  await log.mark()
  assertHit(await explorer.clickEntity(spatial), spatial, 'the SPATIAL emitter')
  await log.waitFor(new RegExp(`^\\[S12-AUDIO\\] SPATIAL ON \\(toggle #${before.toggles + 1}\\)$`))
  await boardWhen(explorer, (read) => read.spatialOn && read.toggles === before.toggles + 1, 'SPATIAL on')
}, options)

scenario('S12 the client reports the spatial loop loading and playing', async () => {}, {
  ...options,
  todo: 'the client writes AudioEvent for audio streams and videos, not for an AudioSource, so the scene logs no "SPATIAL media state ->" line; and no console line reads the emitter\'s playing state'
})

scenario('S12 a click on ONE-SHOT plays it once', async ({ explorer }) => {
  const oneShot = await entityId(explorer, 'S12 ONE-SHOT emitter')
  await standAt(explorer, ONE_SHOT_AT)
  const before = await s12Board(explorer)
  const log = new SceneLog(explorer)
  await log.mark()
  assertHit(await explorer.clickEntity(oneShot), oneShot, 'the ONE-SHOT emitter')
  await log.waitFor(new RegExp(`^\\[S12-AUDIO\\] ONE-SHOT play #${before.plays + 1}$`))
  await boardWhen(explorer, (read) => read.plays === before.plays + 1, 'one more play')
}, options)

scenario('S12 the one-shot logs its finish', async () => {}, {
  ...options,
  todo: 'a finished AudioSource sends no event and keeps playing:true in the scene\'s view, so the scene never sees the clip end and logs no "ONE-SHOT finished"'
})

scenario('S12 a second click on SPATIAL turns its loop off', async ({ explorer }) => {
  const spatial = await entityId(explorer, 'S12 SPATIAL emitter')
  await standAt(explorer, SPATIAL_AT)
  const before = await s12Board(explorer)
  assert.equal(before.spatialOn, true, 'SPATIAL should be on from the step before')
  const log = new SceneLog(explorer)
  await log.mark()
  assertHit(await explorer.clickEntity(spatial), spatial, 'the SPATIAL emitter')
  await log.waitFor(new RegExp(`^\\[S12-AUDIO\\] SPATIAL off \\(toggle #${before.toggles + 1}\\)$`))
  await boardWhen(explorer, (read) => !read.spatialOn && read.toggles === before.toggles + 1, 'SPATIAL off')
}, options)

scenario('S12 off the parcel the scene is no longer the one under the player', async ({ explorer, restore }) => {
  const stand = await mark(explorer, 'S12 stand mark')
  restore(async () => {
    await approach(explorer, stand, ONE_SHOT_AT)
    await explorer.setCameraMode('third_person')
    if ((await explorer.photoMode()).active) await explorer.photoMode('off')
  })
  await standAt(explorer, ONE_SHOT_AT)
  const here = await mediaHere(explorer)
  assert.equal(typeof here.scene, 'string', 'the showcase should be the scene under the player')
  // just west of the scene's bounds
  await approach(explorer, world(-3, 0, 27), ONE_SHOT_AT)
  const away = await mediaHere(explorer)
  assert.notEqual(away.scene, here.scene, 'off the parcel the showcase should not be the scene under the player')
  await approach(explorer, stand, ONE_SHOT_AT)
  await explorer.setCameraMode('third_person')
}, options)
