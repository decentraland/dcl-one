// A tick that covers frames the scene missed: they run on the last tick's keys, and the tick's own frame on its own, for
// the walk, the jump and the glider alike (src/clock.ts). And keys that change on the tick a jump leaves the ground. The
// whole scene runs, over a flat floor at y 0 or a slope.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  AvatarMovement, AvatarMovementInfo, engine, EngineInfo, InputAction, PointerEventsResult, PointerEventType, Raycast,
  RaycastResult, Transform,
} from '@dcl/sdk/ecs'
import { beginTick, missedTime, ownTime } from '../src/clock'
import { main } from '../src/index'
import { GlideProp, glideProp } from '../src/vertical'

const FRAME = 1 / 60
const zero = { x: 0, y: 0, z: 0 }
const player = engine.PlayerEntity
Transform.create(player)
Transform.create(engine.CameraEntity)
main()

let ticks = 0
let timestamp = 0
let requested = zero
let actual = zero
// the floor's rise per metre forward
let rise = 0
let jogSpeed: number | undefined = undefined
const floor = (position: { z: number }) => rise * position.z

// One tick, `frames` frames after the last one, with the keys that went down and up since: the engine moves the avatar
// at the last reply until the frame before this one, and the reply to this tick moves it from here.
async function tick(frames = 1, keys: { down?: InputAction[], up?: InputAction[] } = {}) {
  ticks++
  const position = Transform.getMutable(player).position
  // the frame the last tick replied in has moved the avatar already
  for (let i = 1; i < frames; i++) move(position)
  EngineInfo.createOrReplace(engine.RootEntity, {
    frameNumber: ticks, tickNumber: ticks, totalRuntime: ticks * FRAME, totalRuntimeF64: ticks * FRAME, sceneHidden: false,
  })
  AvatarMovementInfo.createOrReplace(player, {
    stepTime: FRAME, previousStepTime: frames * FRAME, requestedVelocity: requested, actualVelocity: actual,
    externalVelocity: zero, activeAvatarLocomotionSettings: { jogSpeed }, activeInputModifier: undefined, controlled: true,
  })
  for (const [entity, ray, transform] of engine.getEntitiesWith(Raycast, Transform)) {
    if (ray.direction?.$case !== 'globalDirection' || ray.direction.globalDirection.y !== -1) continue
    const direction = { x: 0, y: -1, z: 0 }
    const globalOrigin = { x: position.x, y: position.y + transform.position.y, z: position.z }
    const length = globalOrigin.y - floor(position)
    const up = Math.hypot(1, rise)
    const normalHit = { x: 0, y: 1 / up, z: -rise / up }
    const hits = length <= ray.maxDistance
      ? [{ position: { ...globalOrigin, y: floor(position) }, globalOrigin, direction, normalHit, length }] : []
    RaycastResult.createOrReplace(entity, { globalOrigin, direction, hits, tickNumber: ticks })
  }
  for (const [state, buttons] of [[PointerEventType.PET_DOWN, keys.down], [PointerEventType.PET_UP, keys.up]] as const) {
    for (const button of buttons ?? []) {
      PointerEventsResult.addValue(engine.RootEntity, { button, state, hit: undefined, timestamp: ++timestamp, tickNumber: ticks })
    }
  }
  await engine.update(FRAME)
  requested = { ...AvatarMovement.get(player).velocity! }
  move(position)
  return requested
}

function move(position: { x: number, y: number, z: number }) {
  const { y } = position
  position.x += requested.x * FRAME
  position.z += requested.z * FRAME
  position.y = Math.max(floor(position), y + requested.y * FRAME)
  actual = { ...requested, y: (position.y - y) / FRAME }
}

const IA_JUMP = InputAction.IA_JUMP
const IA_FORWARD = InputAction.IA_FORWARD
const IA_RIGHT = InputAction.IA_RIGHT
const IA_BACKWARD = InputAction.IA_BACKWARD

// Back on the ground, no key held, every timer of the last jump run out.
async function land() {
  await tick(1, { up: [IA_JUMP, IA_FORWARD, IA_RIGHT, IA_BACKWARD] })
  for (let i = 0; i < 200; i++) await tick()
  const { position } = Transform.get(player)
  assert.ok(position.y < floor(position) + 1e-3 && glideProp === GlideProp.CLOSED)
}

test('a walk and a jump start on the tick that brings the press, whether or not the scene missed a frame', async () => {
  for (const frames of [1, 2, 4]) {
    await land()
    const walk = await tick(frames, { down: [IA_FORWARD] })
    assert.ok(walk.z > 0, `the walk after ${frames} frames`)
    await land()
    const jump = await tick(frames, { down: [IA_JUMP] })
    assert.ok(jump.y > 1, `the jump after ${frames} frames: ${jump.y}`)
  }
})

// A jump held for 13 ticks, then the ticks left until 0.55 s after its press: past the air jump's cooldown and the time
// the glider waits after a jump.
async function jump(down: InputAction[] = [IA_JUMP]) {
  await tick(1, { down })
  for (let i = 0; i < 12; i++) await tick()
  await tick(1, { up: [IA_JUMP] })
  for (let i = 0; i < 19; i++) await tick()
}

test('a tap of the jump key opens the glider when its press comes on a late tick', async () => {
  for (const frames of [1, 2, 4]) {
    await land()
    await jump()
    await jump()
    assert.equal(glideProp, GlideProp.CLOSED)
    await tick(frames, { down: [IA_JUMP] })
    await tick(1, { up: [IA_JUMP] })
    assert.equal(glideProp, GlideProp.OPENING, `a press ${frames} frames after the last tick`)
  }
})

test('an air jump launches up and to the side on the same tick, whatever frames the scene missed', async () => {
  for (const pattern of [[1], [2], [1, 2], [1, 3, 1, 1, 2], [4, 1]]) {
    await land()
    await jump([IA_JUMP, IA_FORWARD])
    await tick(pattern[0], { down: [IA_JUMP] })
    // the launch goes along the keys held by then, to the side
    await tick(pattern[1 % pattern.length], { down: [IA_RIGHT], up: [IA_FORWARD] })
    let up = -1, side = -1
    for (let i = 2, before = requested; i < 20; i++) {
      const v = await tick(pattern[i % pattern.length])
      if (up < 0 && v.y - before.y > 3) up = i
      if (side < 0 && v.x > 7.9) side = i
      before = v
    }
    assert.ok(up > 0 && up === side, `frames ${pattern}: up on tick ${up}, sideways on ${side}`)
  }
})

test('a tick that missed nothing runs whole on its own keys, however the engine rounds its times', () => {
  for (const rounding of [-4e-9, 0, 4e-9]) {
    beginTick(FRAME, FRAME)
    beginTick(FRAME + rounding, FRAME)
    assert.equal(missedTime, 0)
    assert.ok(Math.abs(ownTime - FRAME) < 1e-8)
  }
  beginTick(3 * FRAME, FRAME)
  assert.ok(Math.abs(missedTime - 2 * FRAME) < 1e-9 && Math.abs(ownTime - FRAME) < 1e-9)
})

test('a direction pressed on the tick of the jump takes the slope speed of that direction', async () => {
  rise = 0.5
  const fastest: number[] = []
  for (const early of [0, 1]) {
    await land()
    await tick(1, { down: [IA_FORWARD] })
    for (let i = 0; i < 30; i++) await tick()
    await tick(1, { up: [IA_FORWARD] })
    for (let i = 0; i < 30; i++) await tick()
    if (early) await tick(1, { down: [IA_BACKWARD] })
    await tick(1, { down: early ? [IA_JUMP] : [IA_JUMP, IA_BACKWARD] })
    let speed = 0
    for (let i = 0; i < 60; i++) speed = Math.max(speed, Math.abs((await tick()).z))
    fastest.push(speed)
  }
  rise = 0
  Transform.getMutable(player).position = { ...zero }
  assert.ok(fastest[0] > 9.3 && Math.abs(fastest[0] - fastest[1]) < 0.05, `down the slope: ${fastest}`)
})

test('keys let go on the tick of the jump stop the move as on the ground', async () => {
  await land()
  await tick(1, { down: [IA_FORWARD] })
  for (let i = 0; i < 30; i++) await tick()
  const { z } = Transform.get(player).position
  await tick(1, { down: [IA_JUMP], up: [IA_FORWARD] })
  for (let i = 0; i < 60; i++) await tick()
  const carried = Transform.get(player).position.z - z
  assert.ok(carried < 0.3, `carried ${carried} m`)
})

test('a jog speed that is not finite leaves the default, and the next one counts', async () => {
  await land()
  await tick(1, { down: [IA_FORWARD] })
  for (const [set, speed] of [[Infinity, 8], [NaN, 8], [5, 5]]) {
    jogSpeed = set
    for (let i = 0; i < 60; i++) await tick()
    assert.ok(Math.abs(requested.z - speed) < 0.05, `${set}: ${requested.z}`)
  }
  jogSpeed = undefined
})
