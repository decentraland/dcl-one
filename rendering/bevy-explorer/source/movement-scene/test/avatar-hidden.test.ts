import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  AudioSource, AvatarAnimationState, AvatarMovement, AvatarMovementInfo, engine, InputAction, PointerEventsResult,
  PointerEventType, Raycast, RaycastResult, Transform,
} from '@dcl/sdk/ecs'
import { CHARACTER_ANIMATOR } from '../src/character-animator'
import { GLIDER_LOOPS } from '../src/glider-sound'
import { main } from '../src/index'
import { DT } from './player'

// The scene itself (src/index.ts) over ticks of 1/60 s, with the engine's side played here: it applies the velocity the
// scene replied, over ground at height 0, plays the published clip and reports both, with whether the avatar is hidden.
const player = engine.PlayerEntity
const position = { x: 8, y: 0, z: 8 }
let velocity = { x: 0, y: 0, z: 0 }
let playing: AvatarAnimationState | undefined
let presses = 0

// `move`: the velocity of a move the engine makes itself, which it reports with no requested velocity.
async function tick(hidden: boolean, move?: { x: number; y: number; z: number }): Promise<string[]> {
  const applied = move ?? velocity
  position.x += applied.x * DT
  position.y = Math.max(0, position.y + applied.y * DT)
  position.z += applied.z * DT
  Transform.createOrReplace(player, { position: { ...position } })
  AvatarMovementInfo.createOrReplace(player, {
    stepTime: DT, previousStepTime: DT, requestedVelocity: move === undefined ? applied : undefined, actualVelocity: applied,
    activeAnimationState: playing, controlled: true, hidden, externalVelocity: undefined,
    activeAvatarLocomotionSettings: undefined, activeInputModifier: undefined,
  })
  // the casts find nothing: over open air, and the scene counts height 0 as ground
  for (const [entity] of engine.getEntitiesWith(Raycast)) {
    RaycastResult.createOrReplace(entity, { hits: [], globalOrigin: undefined, direction: undefined, tickNumber: 0 })
  }
  await engine.update(DT)
  const reply = AvatarMovement.get(player)
  velocity = { ...reply.velocity! }
  const { src, speed, loop, idle, playbackTime, sounds } = reply.animation!
  const { length } = CHARACTER_ANIMATOR.clips[src]
  const at = (playbackTime ?? (playing?.src === src ? playing.playbackTime : 0)) + DT * speed
  playing = { src, speed, loop, idle, playbackTime: loop ? at % length : Math.min(at, length), duration: length, loopCount: 0 }
  return [...sounds]
}

async function ticks(count: number, hidden: boolean, move?: { x: number; y: number; z: number }): Promise<string[]> {
  const sounds: string[] = []
  for (let i = 0; i < count; i++) sounds.push(...await tick(hidden, move))
  return sounds
}

function jumpKey(state: PointerEventType) {
  presses += 1
  PointerEventsResult.addValue(engine.RootEntity, {
    button: InputAction.IA_JUMP, state, timestamp: presses, tickNumber: presses, analog: undefined, hit: undefined,
  })
}

const loopsPlaying = () => [...engine.getEntitiesWith(AudioSource)]
  .filter(([, source]) => Object.values(GLIDER_LOOPS).includes(source.audioClipUrl) && source.playing).length

test("the scene's sounds and the glider's loops stop on the ticks the engine reports the avatar hidden", async () => {
  Transform.create(engine.CameraEntity)
  main()
  await ticks(30, false)

  const jog = { x: 8, y: 0, z: 0 }
  assert.ok((await ticks(60, false, jog)).length > 0, 'steps while shown')
  assert.deepEqual(await ticks(60, true, jog), [], 'no step while hidden')
  assert.ok((await ticks(60, false, jog)).length > 0, 'steps once it shows again')
  await ticks(60, false)

  // the engine places the avatar high in the air; an air jump, then the key held: the glider opens
  position.y = 50
  await tick(false, { x: 0, y: 0, z: 0 })
  await ticks(30, false)
  jumpKey(PointerEventType.PET_DOWN)
  await ticks(6, false)
  jumpKey(PointerEventType.PET_UP)
  await ticks(60, false)
  jumpKey(PointerEventType.PET_DOWN)
  await ticks(30, false)
  assert.equal(loopsPlaying(), 2, 'the loops play while the glider is out')
  await tick(true)
  assert.equal(loopsPlaying(), 0, 'the loops stop while hidden')
  await tick(false)
  assert.equal(loopsPlaying(), 2, 'the loops play once it shows again')
})
