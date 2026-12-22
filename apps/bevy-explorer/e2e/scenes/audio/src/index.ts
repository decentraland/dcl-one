import type { Entity } from '@dcl/sdk/ecs'
import { AudioEvent, AudioSource, AudioStream, Material, MediaState, MeshRenderer, Transform, engine } from '@dcl/sdk/ecs'
import { Color4, Vector3 } from '@dcl/sdk/math'

/**
 * audio: the emitters of `specs/audio-events.test.ts`, which serves this scene from a loopback
 * realm. Scene audio through the engine: AudioSource clips (kira on the standalone, a page graph
 * on the web) and AudioStreams (FFmpeg on the standalone, the page's media element on the web),
 * and the `AudioEvent`s they report.
 *
 * Four boxes facing the spawn, each an emitter:
 *   - `clip` (4, 1.5, 8): a 3 s tone (`assets/audio/tone_440_3s.mp3`, `generate-fixture.sh`)
 *     that plays once. The engine writes its `playing` back to false when it ends.
 *   - `bad clip` (4, 1.5, 12): a clip path the scene's content does not have.
 *   - `stream` (8, 1.5, 8): the 20 s tone streamed from the scene's own content.
 *   - `bad stream` (12, 1.5, 8): a url nothing answers.
 *
 * It logs `audio ready` once all exist, `audio <name> state=<MediaState name>` for every
 * `AudioEvent` the engine appends, in order, and `audio clip playing=<bool>` whenever the clip's
 * `playing` changes.
 */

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

  const badClip = box(Vector3.create(4, 1.5, 12), Color4.create(0.9, 0.7, 0.2, 1))
  AudioSource.create(badClip, { audioClipUrl: 'assets/audio/missing.mp3', playing: true, loop: false, volume: 1 })

  const stream = box(Vector3.create(8, 1.5, 8), Color4.create(0.2, 0.7, 0.3, 1))
  AudioStream.create(stream, { url: 'assets/audio/tone_440_loop.mp3', playing: true, volume: 1 })

  const badStream = box(Vector3.create(12, 1.5, 8), Color4.create(0.3, 0.3, 0.9, 1))
  AudioStream.create(badStream, { url: 'https://127.0.0.1:9/missing.mp3', playing: true, volume: 1 })

  const emitters: [string, Entity][] = [
    ['clip', clip],
    ['bad clip', badClip],
    ['stream', stream],
    ['bad stream', badStream]
  ]
  // the newest event logged per emitter: the engine's event counter only grows
  const logged = new Map<Entity, number>()
  let clipPlaying: boolean | undefined
  engine.addSystem(() => {
    for (const [name, entity] of emitters) {
      let newest = logged.get(entity) ?? -1
      for (const event of AudioEvent.get(entity)) {
        if (event.timestamp <= newest) continue
        newest = event.timestamp
        console.log(`audio ${name} state=${STATE_NAMES[event.state]}`)
      }
      logged.set(entity, newest)
    }
    const playing = AudioSource.getOrNull(clip)?.playing
    if (playing !== clipPlaying) {
      clipPlaying = playing
      console.log(`audio clip playing=${playing}`)
    }
  })
  console.log('audio ready')
}
