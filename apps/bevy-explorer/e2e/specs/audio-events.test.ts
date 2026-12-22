// Audio events: unity-explorer's AudioEventsSystemShould tests, as far as a scene can show them, as
// the table below classes them. The `audio` scene (`scenes/audio`) plays a clip that ends, a clip
// whose file it lacks, a stream and a stream nothing serves, and logs every `AudioEvent` the engine
// appends to each
// (`audio <name> state=<MediaState>`) and each change of the clip's `playing`
// (`audio clip playing=<bool>`).
//
// | Unity test | Here | Class |
// | --- | --- | --- |
// | WriteBackNaturalFinishExactlyOnce | the clip ends: `playing=false` written back once, its url and loop kept | Port |
// | NotEmitEventsWhenStateIsUnchanged | the clip reports Loading, Playing, Ready, each once; no stream repeats a state | Port |
// | ReportErrorWhenClipLoadingFailed, ReportErrorWhenConsumedPromiseProducedNoClip | a clip whose path the scene's content lacks reports Error and never plays; an unreachable stream reports Error | Port |
// | NotWriteBackWhenSceneStoppedPlayback, NotWriteBackLoopingAudioSource, DetectNaturalFinishOnlyOnPlayingToReadyTransitionOfNonLoopingPlayingSource | | Gap: the engine's unit tests cover them; the scene shows one clip |
// | NotEmitAudioEventForVideoPlayerOnlyEntity | | Gap: only an entity with an AudioSource is read for clip events |
//
// | Scenario                     | Session                      | Needs           |
// | audio events reach the scene | guest, on the loopback realm | the scene built |
//
// The scenario boots a guest on a loopback realm of its own (`driver/realm.ts`) that serves
// `scenes/audio`, points the scene commands at the scene with `/set_scene`, and reads the scene's
// lines through `/scene_logs`, each `AudioSource` through `/inspect_component` and the clips' rows
// through `/media_state`. On the web it shortens the media reopens (`/media_retry_delay`), so the
// unreachable stream gives up within seconds, and presses a key, the page's first user gesture,
// which lets it start audio. It closes its client.
// Build the scene first: `pnpm run build-scenes audio`.
import assert from 'node:assert/strict'
import path from 'node:path'
import { after } from 'node:test'
import { buildScene, readTarget, serveRealm, sleep, spec, until, type BuiltScene, type ScenarioOptions } from '../driver/index.ts'
import { SCENES_DIR } from '../driver/paths.ts'

const scenario = spec(import.meta.url)

const SCENE_DIR = path.join(SCENES_DIR, 'audio')
const SCENE_TITLE = 'audio'
const CLIP_URL = 'assets/audio/tone_440_3s.mp3'
/** A path the scene's content does not have. */
const MISSING_CLIP_URL = 'assets/audio/missing.mp3'
/** The scene's boot and the clip's load, 3 s of play and end, and the streams' first open. */
const EVENTS_TIMEOUT_MS = 60_000
/** The unreachable stream's last state, once it has given up. */
const LAST_ERROR_TIMEOUT_MS = 10_000
/** Longer than the second a repeated state or a second write-back would need to show. */
const SETTLE_MS = 1_500
/** Every wait below at its longest (the scene, the events and, on the web, the reopens), with slack. */
const SCENARIO_TIMEOUT_MS = 3 * EVENTS_TIMEOUT_MS + LAST_ERROR_TIMEOUT_MS + SETTLE_MS + 30_000

const web = readTarget().transport === 'web'

// A scene that is not built fails this scenario, not the whole run.
let scene: BuiltScene | undefined
let sceneError: Error | undefined
try {
  scene = await buildScene(SCENE_DIR)
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  sceneError = new Error(`the audio scene is not ready (${message}); run \`pnpm run build-scenes audio\` in apps/bevy-explorer/e2e`, { cause: error })
}

const server = await serveRealm({ scenes: scene ? [scene] : [], port: 0, realmName: 'e2e-audio-events' })
after(() => server.close())
const SESSION: ScenarioOptions['session'] = { realm: server.realm, position: '0,32', signIn: 'guest' }

/** A `PbAudioSource` as the engine inspects it. */
interface AudioSourceValue {
  audioClipUrl: string
  playing?: boolean
  loop?: boolean
}

/** The states the scene logged for one emitter, in order (`LOG "audio clip state=MS_PLAYING"`). */
const states = (logs: string[], name: string): string[] =>
  logs.flatMap((line) => line.match(new RegExp(`audio ${name} state=(MS_[A-Z]+)`))?.[1] ?? [])

/** The states that follow the same state. */
const repeats = (list: string[]): string[] => list.filter((state, i) => i > 0 && state === list[i - 1])

/** The values the scene logged for the clip's `playing`, in order (`audio clip playing=false`). */
const playingValues = (logs: string[]): string[] => logs.flatMap((line) => line.match(/audio clip playing=(\w+)/)?.[1] ?? [])

scenario(
  'audio events reach the scene',
  async ({ explorer, restore, t }) => {
    restore(() => explorer.setScene())
    if (sceneError) throw sceneError
    if (web) await explorer.mediaRetryDelay(100)
    await until(() => explorer.liveScenes(), (live) => live.some((live) => live.title === SCENE_TITLE), {
      timeoutMs: EVENTS_TIMEOUT_MS,
      intervalMs: 1000,
      what: `/live_scenes to list "${SCENE_TITLE}"`
    })
    await explorer.setScene(SCENE_TITLE)

    // The page starts audio only after a user gesture; one key press stands for the player's first.
    if (web) {
      await explorer.key('ShiftLeft', 'down')
      await explorer.key('ShiftLeft', 'up')
    }

    const settled = (list: string[]) => list.includes('MS_ERROR') || list.includes('MS_PLAYING')
    const logs = await until(
      () => explorer.sceneLogs(200),
      (lines) => {
        const clip = states(lines, 'clip')
        const clipDone = clip.includes('MS_ERROR') || (clip.includes('MS_PLAYING') && clip.at(-1) === 'MS_READY')
        const badClipDone = states(lines, 'bad clip').includes('MS_ERROR')
        return clipDone && badClipDone && settled(states(lines, 'stream')) && states(lines, 'bad stream').includes('MS_ERROR')
      },
      { timeoutMs: EVENTS_TIMEOUT_MS, intervalMs: 500, what: 'the clip to play and end, the missing clip to fail, the stream to play and the unreachable stream to fail' }
    )
    for (const name of ['clip', 'bad clip', 'stream', 'bad stream']) t.diagnostic(`${name}: ${states(logs, name).join(', ')}`)

    // The clip: Loading, Playing once its play has started, Ready once it ends; nothing twice.
    assert.deepEqual(states(logs, 'clip'), ['MS_LOADING', 'MS_PLAYING', 'MS_READY'])

    // The write-back: the clip's AudioSource reads playing=false, its other fields kept; the
    // missing clip's is as the scene wrote it.
    const sources = new Map<string, AudioSourceValue>()
    for (const entity of await explorer.sceneEntities('AudioSource')) {
      const value = await explorer.inspect<AudioSourceValue>(entity, 'AudioSource')
      sources.set(value.audioClipUrl, value)
    }
    const source = sources.get(CLIP_URL)
    assert.ok(source, `the scene has no AudioSource for ${CLIP_URL}`)
    t.diagnostic(`clip source after its end: ${JSON.stringify(source)}`)
    assert.equal(source.playing, false, 'the engine wrote playing=false back after the clip ended')
    assert.equal(source.loop, false, 'the write-back kept loop')
    assert.equal(sources.get(MISSING_CLIP_URL)?.playing, true, 'a clip that never played is not written back')
    const later = await explorer.sceneLogs(200)
    assert.ok(later.some((line) => line.includes('audio clip playing=false')), 'the scene never saw playing=false')
    // `/media_state` lists every scene's clips: this scene's rows, by clip.
    const rows = (await explorer.mediaState()).clips.filter((clip) => clip.scene === SCENE_TITLE)
    const row = rows.find((clip) => clip.clip === CLIP_URL)
    assert.ok(row, `/media_state lists no clip ${CLIP_URL} for the scene`)
    assert.deepEqual([row.requested, row.playing, row.loadState, row.lastEvent], [false, false, 'Loaded', 'MS_READY'])

    // The missing clip: its load fails, which the scene reads as an error; it never plays.
    const badClip = states(logs, 'bad clip')
    assert.equal(badClip.at(-1), 'MS_ERROR', `the missing clip did not end on an error: ${badClip.join(', ')}`)
    assert.ok(!badClip.includes('MS_PLAYING') && !badClip.includes('MS_READY'), `the missing clip played: ${badClip.join(', ')}`)
    const badRow = rows.find((clip) => clip.clip === MISSING_CLIP_URL)
    assert.ok(badRow, `/media_state lists no clip ${MISSING_CLIP_URL} for the scene`)
    assert.deepEqual([badRow.requested, badRow.playing, badRow.loadState, badRow.lastEvent], [true, false, 'Failed', 'MS_ERROR'])

    // The streams: the served tone plays with no error, the unreachable url fails; each state is
    // reported when it changes, never again while it holds. On the web a failed source reads
    // MS_LOADING again while it is reopened, so its outcome is read once it gave up.
    const stream = states(logs, 'stream')
    assert.ok(stream.includes('MS_PLAYING') && !stream.includes('MS_ERROR'), `the stream did not play: ${stream.join(', ')}`)
    if (web) {
      await until(() => explorer.mediaState(), (state) => state.players.some((row) => row.type === 'audio' && row.retryGaveUp === true), {
        timeoutMs: EVENTS_TIMEOUT_MS,
        what: 'the unreachable stream to give up its reopens'
      })
    }
    await until(() => explorer.sceneLogs(200), (lines) => states(lines, 'bad stream').at(-1) === 'MS_ERROR', {
      timeoutMs: LAST_ERROR_TIMEOUT_MS,
      what: 'the unreachable stream to log MS_ERROR last'
    })

    // Once, not again: everything has settled, so a state sent a second time or a second
    // write-back would show within the next second.
    await sleep(SETTLE_MS)
    const end = await explorer.sceneLogs(200)
    t.diagnostic(`bad stream at the end: ${states(end, 'bad stream').join(', ')}`)
    assert.deepEqual(states(end, 'clip'), ['MS_LOADING', 'MS_PLAYING', 'MS_READY'], 'the clip reported a state again')
    assert.deepEqual(playingValues(end), ['true', 'false'], "the clip's playing changed again after its end")
    for (const name of ['bad clip', 'stream', 'bad stream']) assert.deepEqual(repeats(states(end, name)), [], `${name} repeated a state`)
  },
  { session: SESSION, closeSession: true, timeoutMs: SCENARIO_TIMEOUT_MS }
)
