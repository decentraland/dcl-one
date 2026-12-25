// Audio events: unity-explorer's AudioEventsSystemShould tests, as far as a scene can show them, as
// the table below classes them. The `audio` scene (`scenes/audio`) plays a clip that ends, a clip
// whose volume it writes in every tick, a clip that loops until the scene turns its `loop` off, a
// clip whose file it lacks, a stream and a stream nothing serves, and logs every `AudioEvent` the
// engine appends to each (`audio <name> state=<MediaState>`) and each change of the three clips'
// `playing` (`audio clip playing=<bool>`, `audio fading clip playing=<bool>`,
// `audio looped clip playing=<bool>`).
//
// | Unity test | Here | Class |
// | --- | --- | --- |
// | WriteBackNaturalFinishExactlyOnce | the clip ends: `playing=false` written back, its url and loop kept, and the clip does not play again; that the write-back is sent once is the engine's unit test | Port |
// | NotEmitEventsWhenStateIsUnchanged | the clip reports Loading, Playing, Ready, each once; no stream repeats a state | Port |
// | ReportErrorWhenClipLoadingFailed, ReportErrorWhenConsumedPromiseProducedNoClip | a clip whose path the scene's content lacks reports Error and never plays; an unreachable stream reports Error | Port |
// | NotWriteBackWhenSceneStoppedPlayback, NotWriteBackLoopingAudioSource, DetectNaturalFinishOnlyOnPlayingToReadyTransitionOfNonLoopingPlayingSource | | Gap: the engine's unit tests cover them; the scene shows one clip |
// | NotEmitAudioEventForVideoPlayerOnlyEntity | | Gap: only an entity with an AudioSource is read for clip events |
//
// Beside those tests, `fading clip` shows a scene that writes its AudioSource in every tick, as a
// fade does: a write lands in every frame around the clip's end, and the clip still reports its end,
// has `playing=false` written back and does not play again. `looped clip` shows a clip whose `loop`
// the scene turns off during its second pass: the pass plays to its end, about two seconds later,
// and only then is the end reported and written back (`audio looped clip ended <ms> ms after
// loop=false`). It is neither cut off there nor played once more from its start. While it plays,
// its `/media_state` row carries what the engine plays (`timeSeconds`, `appliedVolume`), which no
// component of the scene does; both are null again once it has ended.
//
// | Scenario                     | Session                      | Needs                                                           |
// | audio events reach the scene | guest, on the loopback realm | the scene built; on the standalone, an audio output device      |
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
import { buildScene, readTarget, serveRealm, sleep, spec, until, type BuiltScene, type MediaClipRow, type ScenarioOptions } from '../driver/index.ts'
import { SCENES_DIR } from '../driver/paths.ts'

const scenario = spec(import.meta.url)

const SCENE_DIR = path.join(SCENES_DIR, 'audio')
const SCENE_TITLE = 'audio'
const CLIP_URL = 'assets/audio/tone_440_3s.mp3'
/** A path the scene's content does not have. */
const MISSING_CLIP_URL = 'assets/audio/missing.mp3'
/** The clip whose volume the scene writes in every tick. */
const FADING_CLIP_URL = 'assets/audio/tone_440_fade.mp3'
/** The clip that loops until the scene turns its `loop` off, four seconds into its play. */
const LOOPED_CLIP_URL = 'assets/audio/tone_440_looped.mp3'
/**
 * How long after `loop` is turned off the looped clip ends, by the scene's ticks: the two seconds
 * left of the 3 s tone's second pass. A clip cut off there ends at once, and one played again from
 * its start three seconds later.
 */
const LOOP_END_MS = { min: 1_000, max: 2_800 }
/** The looped clip's volume in the scene: the most the engine can send for it. */
const LOOPED_CLIP_VOLUME = 0.6
/** The 3 s tone's length with the padding its encoding adds. */
const TONE_MAX_S = 3.2
/** The states of a clip that loads, plays once and ends. */
const PLAYED_ONCE = ['MS_LOADING', 'MS_PLAYING', 'MS_READY']
/** The scene's boot and the clips' load, play (3 s, and about 6 s for the looped clip) and end, and the streams' first open. */
const EVENTS_TIMEOUT_MS = 60_000
/** The unreachable stream's last state, once it has given up. */
const LAST_ERROR_TIMEOUT_MS = 10_000
/** Longer than the second a repeated state or a clip that plays again would need to show. */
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

/** The values the scene logged for a clip's `playing`, in order (`audio clip playing=false`). */
const playingValues = (logs: string[], name: string): string[] =>
  logs.flatMap((line) => line.match(new RegExp(`audio ${name} playing=(\\w+)`))?.[1] ?? [])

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
    // The looped clip's row, each time the wait below finds its play started.
    const sounding: MediaClipRow[] = []
    const logs = await until(
      async () => {
        const row = (await explorer.mediaState()).clips.find((clip) => clip.scene === SCENE_TITLE && clip.clip === LOOPED_CLIP_URL)
        if (row?.playing) sounding.push(row)
        return explorer.sceneLogs(200)
      },
      (lines) => {
        const clipDone = (name: string) => {
          const clip = states(lines, name)
          return clip.includes('MS_ERROR') || (clip.includes('MS_PLAYING') && clip.at(-1) === 'MS_READY')
        }
        const badClipDone = states(lines, 'bad clip').includes('MS_ERROR')
        const clipsDone = clipDone('clip') && clipDone('fading clip') && clipDone('looped clip')
        return clipsDone && badClipDone && settled(states(lines, 'stream')) && states(lines, 'bad stream').includes('MS_ERROR')
      },
      { timeoutMs: EVENTS_TIMEOUT_MS, intervalMs: 500, what: 'the three clips to play and end, the missing clip to fail, the stream to play and the unreachable stream to fail' }
    )
    for (const name of ['clip', 'fading clip', 'looped clip', 'bad clip', 'stream', 'bad stream']) t.diagnostic(`${name}: ${states(logs, name).join(', ')}`)

    // The clips: Loading, Playing once the play has started, Ready once it ends; nothing twice.
    // The scene's write of the fading clip in every tick hides neither its end nor plays it again.
    assert.deepEqual(states(logs, 'clip'), PLAYED_ONCE)
    assert.deepEqual(states(logs, 'fading clip'), PLAYED_ONCE)

    // The looped clip: turning `loop` off lets the pass it is in play to its end. The end is
    // reported then, not at the write, and the clip is not played once more from its start.
    assert.deepEqual(states(logs, 'looped clip'), PLAYED_ONCE)
    const released = logs.findIndex((line) => line.includes('audio looped clip loop=false'))
    const ready = logs.findIndex((line) => line.includes('audio looped clip state=MS_READY'))
    assert.ok(released >= 0 && released < ready, 'the looped clip ended before the scene turned its loop off')
    const endedAfterMs = Number(logs.join('\n').match(/audio looped clip ended (\d+) ms after loop=false/)?.[1])
    t.diagnostic(`looped clip ended ${endedAfterMs} ms after loop=false`)
    assert.ok(
      endedAfterMs >= LOOP_END_MS.min && endedAfterMs <= LOOP_END_MS.max,
      `the looped clip ended ${endedAfterMs} ms after its loop was turned off, not with the pass it was in (${LOOP_END_MS.min} to ${LOOP_END_MS.max} ms)`
    )

    // What the engine played of it, which the scene's components do not carry: a position within
    // the tone that moves, and a gain no louder than the clip's volume, as the player stands away
    // from it.
    t.diagnostic(`looped clip while it played: ${sounding.map((row) => `${row.timeSeconds}s at ${row.appliedVolume}`).join(', ')}`)
    assert.ok(sounding.length >= 2, `/media_state showed the looped clip playing ${sounding.length} times in about six seconds of polls`)
    for (const row of sounding) {
      assert.ok(row.timeSeconds !== null && row.timeSeconds >= 0 && row.timeSeconds <= TONE_MAX_S, `the looped clip's play is at ${row.timeSeconds} s of a 3 s tone`)
      assert.ok(row.appliedVolume !== null && row.appliedVolume > 0 && row.appliedVolume <= LOOPED_CLIP_VOLUME, `the looped clip plays at a gain of ${row.appliedVolume}, with a volume of ${LOOPED_CLIP_VOLUME}`)
    }
    assert.ok(new Set(sounding.map((row) => row.timeSeconds)).size > 1, 'the position of the looped clip did not move while it played')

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
    const fading = sources.get(FADING_CLIP_URL)
    assert.ok(fading, `the scene has no AudioSource for ${FADING_CLIP_URL}`)
    t.diagnostic(`fading clip source after its end: ${JSON.stringify(fading)}`)
    assert.equal(fading.playing, false, "the engine wrote playing=false back after the fading clip ended, over the scene's writes")
    const looped = sources.get(LOOPED_CLIP_URL)
    assert.ok(looped, `the scene has no AudioSource for ${LOOPED_CLIP_URL}`)
    t.diagnostic(`looped clip source after its end: ${JSON.stringify(looped)}`)
    assert.deepEqual([looped.playing, looped.loop], [false, false], "the engine wrote playing=false back after the looped clip's last pass, over the scene's loop=false")
    assert.equal(sources.get(MISSING_CLIP_URL)?.playing, true, 'a clip that never played is not written back')
    const later = await explorer.sceneLogs(200)
    assert.ok(later.some((line) => line.includes('audio clip playing=false')), 'the scene never saw playing=false')
    assert.ok(later.some((line) => line.includes('audio fading clip playing=false')), 'the scene never saw playing=false for the fading clip')
    assert.ok(later.some((line) => line.includes('audio looped clip playing=false')), 'the scene never saw playing=false for the looped clip')
    // `/media_state` lists every scene's clips: this scene's rows, by clip.
    const rows = (await explorer.mediaState()).clips.filter((clip) => clip.scene === SCENE_TITLE)
    const row = rows.find((clip) => clip.clip === CLIP_URL)
    assert.ok(row, `/media_state lists no clip ${CLIP_URL} for the scene`)
    assert.deepEqual([row.requested, row.playing, row.loadState, row.lastEvent], [false, false, 'Loaded', 'MS_READY'])
    const fadingRow = rows.find((clip) => clip.clip === FADING_CLIP_URL)
    assert.ok(fadingRow, `/media_state lists no clip ${FADING_CLIP_URL} for the scene`)
    assert.deepEqual([fadingRow.requested, fadingRow.playing, fadingRow.loadState, fadingRow.lastEvent], [false, false, 'Loaded', 'MS_READY'])
    const loopedRow = rows.find((clip) => clip.clip === LOOPED_CLIP_URL)
    assert.ok(loopedRow, `/media_state lists no clip ${LOOPED_CLIP_URL} for the scene`)
    assert.deepEqual([loopedRow.requested, loopedRow.playing, loopedRow.loadState, loopedRow.lastEvent], [false, false, 'Loaded', 'MS_READY'])
    // No play is left to read of a clip that has ended.
    for (const ended of [row, fadingRow, loopedRow]) assert.deepEqual([ended.timeSeconds, ended.appliedVolume], [null, null], `${ended.clip} still reads a play`)

    // The missing clip: its load fails, which the scene reads as an error; it never plays.
    const badClip = states(logs, 'bad clip')
    assert.equal(badClip.at(-1), 'MS_ERROR', `the missing clip did not end on an error: ${badClip.join(', ')}`)
    assert.ok(!badClip.includes('MS_PLAYING') && !badClip.includes('MS_READY'), `the missing clip played: ${badClip.join(', ')}`)
    const badRow = rows.find((clip) => clip.clip === MISSING_CLIP_URL)
    assert.ok(badRow, `/media_state lists no clip ${MISSING_CLIP_URL} for the scene`)
    assert.deepEqual([badRow.requested, badRow.playing, badRow.loadState, badRow.lastEvent], [true, false, 'Failed', 'MS_ERROR'])
    assert.deepEqual([badRow.timeSeconds, badRow.appliedVolume], [null, null], 'a clip that never played reads a play')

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

    // Not again: everything has settled, so a state sent a second time or a clip that plays
    // again would show within the next second. A second identical write-back would not: the
    // scene logs `playing` only when it changes, and the engine's unit tests cover that.
    await sleep(SETTLE_MS)
    const end = await explorer.sceneLogs(200)
    t.diagnostic(`bad stream at the end: ${states(end, 'bad stream').join(', ')}`)
    for (const name of ['clip', 'fading clip', 'looped clip']) {
      assert.deepEqual(states(end, name), PLAYED_ONCE, `the ${name} reported a state again`)
      assert.deepEqual(playingValues(end, name), ['true', 'false'], `the ${name}'s playing changed again after its end`)
    }
    for (const name of ['bad clip', 'stream', 'bad stream']) assert.deepEqual(repeats(states(end, name)), [], `${name} repeated a state`)
  },
  { session: SESSION, closeSession: true, timeoutMs: SCENARIO_TIMEOUT_MS }
)
