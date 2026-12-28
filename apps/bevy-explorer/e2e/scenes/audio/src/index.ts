import type { Entity } from '@dcl/sdk/ecs'
import { AudioEvent, AudioSource, AudioStream, Material, MediaState, MeshRenderer, Transform, engine } from '@dcl/sdk/ecs'
import { Color4, Vector3 } from '@dcl/sdk/math'

/**
 * audio: the emitters of `specs/audio-events.test.ts`, which serves this scene from a loopback
 * realm. Scene audio through the engine: AudioSource clips (kira on the standalone, a page graph
 * on the web) and AudioStreams (FFmpeg on the standalone, the page's media element on the web),
 * and the `AudioEvent`s they report.
 *
 * Six boxes facing the spawn, each an emitter:
 *   - `clip` (4, 1.5, 8): a 3 s tone (`assets/audio/tone_440_3s.mp3`, `generate-fixture.sh`)
 *     that plays once. The engine writes its `playing` back to false when it ends.
 *   - `fading clip` (8, 1.5, 12): the same tone under another name, whose volume the scene
 *     writes in every tick for as long as it runs, as a fade does. A write lands in every frame
 *     around its end, and it still ends once.
 *   - `looped clip` (12, 1.5, 12): the same tone under a third name, looping. Once it has
 *     played for `LOOP_RELEASE_S`, into its second pass, the scene turns its `loop` off and
 *     writes nothing else: the pass plays to its end, and only then does the clip end.
 *   - `bad clip` (4, 1.5, 12): a clip path the scene's content does not have.
 *   - `stream` (8, 1.5, 8): the 20 s tone streamed from the scene's own content.
 *   - `bad stream` (12, 1.5, 8): a url nothing answers.
 *
 * It logs `audio ready` once all exist, `audio <name> state=<MediaState name>` for every
 * `AudioEvent` the engine appends, in order, and `audio <clip name> playing=<bool>` whenever
 * the `playing` of one of the three clips that play changes. For the looped clip it also logs
 * `audio looped clip loop=false` when it turns `loop` off, and
 * `audio looped clip ended <ms> ms after loop=false` on the first `MS_READY` after that, by the
 * time its ticks counted.
 */

/** How long the looped clip plays before its `loop` is turned off: past the 3 s tone's first pass. */
const LOOP_RELEASE_S = 4

/** `MediaState`'s names: the SDK's enum is a `const enum`, which has no reverse mapping. */
const STATE_NAMES: Record<MediaState, string> = {
  [MediaState.MS_NONE]: 'MS_NONE',
  [MediaState.MS_ERROR]: 'MS_ERROR',
  [MediaState.MS_LOADING]: 'MS_LOADING',
  [MediaState.MS_READY]: 'MS_READY',
  [MediaState.MS_PLAYING]: 'MS_PLAYING',
  [MediaState.MS_BUFFERING]: 'MS_BUFFERING',
  [MediaState.MS_SEEKING]: 'MS_SEEKING',
  [MediaState.MS_PAUSED]: 'MS_PAUSED'
}

function box(position: Vector3, color: Color4): Entity {
  const entity = engine.addEntity()
  Transform.create(entity, { position, scale: Vector3.create(1.5, 1.5, 1.5) })
  MeshRenderer.setBox(entity)
  Material.setPbrMaterial(entity, { albedoColor: color, roughness: 0.8, metallic: 0 })
  return entity
}

export function main(): void {
  const clip = box(Vector3.create(4, 1.5, 8), Color4.create(0.9, 0.3, 0.2, 1))
  AudioSource.create(clip, { audioClipUrl: 'assets/audio/tone_440_3s.mp3', playing: true, loop: false, volume: 1 })

  const fadingClip = box(Vector3.create(8, 1.5, 12), Color4.create(0.9, 0.4, 0.7, 1))
  AudioSource.create(fadingClip, { audioClipUrl: 'assets/audio/tone_440_fade.mp3', playing: true, loop: false, volume: 0.6 })

  const loopedClip = box(Vector3.create(12, 1.5, 12), Color4.create(0.2, 0.8, 0.9, 1))
  AudioSource.create(loopedClip, { audioClipUrl: 'assets/audio/tone_440_looped.mp3', playing: true, loop: true, volume: 0.6 })

  const badClip = box(Vector3.create(4, 1.5, 12), Color4.create(0.9, 0.7, 0.2, 1))
  AudioSource.create(badClip, { audioClipUrl: 'assets/audio/missing.mp3', playing: true, loop: false, volume: 1 })

  const stream = box(Vector3.create(8, 1.5, 8), Color4.create(0.2, 0.7, 0.3, 1))
  AudioStream.create(stream, { url: 'assets/audio/tone_440_loop.mp3', playing: true, volume: 1 })

  const badStream = box(Vector3.create(12, 1.5, 8), Color4.create(0.3, 0.3, 0.9, 1))
  AudioStream.create(badStream, { url: 'https://127.0.0.1:9/missing.mp3', playing: true, volume: 1 })

  const clips: [string, Entity][] = [
    ['clip', clip],
    ['fading clip', fadingClip],
    ['looped clip', loopedClip]
  ]
  const emitters: [string, Entity][] = [
    ...clips,
    ['bad clip', badClip],
    ['stream', stream],
    ['bad stream', badStream]
  ]
  // the newest event logged per emitter: the engine's event counter only grows
  const logged = new Map<Entity, number>()
  const playingLogged = new Map<Entity, boolean | undefined>()
  let tick = 0
  // the looped clip: seconds since its play started, and since its `loop` was turned off
  let loopedFor: number | undefined
  let releasedFor: number | undefined
  let loopedEnded = false
  engine.addSystem((dt: number) => {
    // every tick writes the fading clip's AudioSource: its volume and nothing else
    tick += 1
    const fading = AudioSource.getMutableOrNull(fadingClip)
    if (fading) fading.volume = tick % 2 === 0 ? 0.6 : 0.5
    if (loopedFor !== undefined) loopedFor += dt
    if (releasedFor !== undefined) releasedFor += dt
    if (loopedFor !== undefined && loopedFor >= LOOP_RELEASE_S && releasedFor === undefined) {
      AudioSource.getMutable(loopedClip).loop = false
      releasedFor = 0
      console.log('audio looped clip loop=false')
    }
    for (const [name, entity] of emitters) {
      let newest = logged.get(entity) ?? -1
      for (const event of AudioEvent.get(entity)) {
        if (event.timestamp <= newest) continue
        newest = event.timestamp
        console.log(`audio ${name} state=${STATE_NAMES[event.state]}`)
        if (entity !== loopedClip) continue
        if (event.state === MediaState.MS_PLAYING && loopedFor === undefined) loopedFor = 0
        if (event.state === MediaState.MS_READY && releasedFor !== undefined && !loopedEnded) {
          loopedEnded = true
          console.log(`audio looped clip ended ${Math.round(releasedFor * 1000)} ms after loop=false`)
        }
      }
      logged.set(entity, newest)
    }
    for (const [name, entity] of clips) {
      const playing = AudioSource.getOrNull(entity)?.playing
      if (playingLogged.has(entity) && playingLogged.get(entity) === playing) continue
      playingLogged.set(entity, playing)
      console.log(`audio ${name} playing=${playing}`)
    }
  })
  console.log('audio ready')
}
