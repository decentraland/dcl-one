import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  AvatarMovement, AvatarMovementInfo, engine, EngineInfo, InputAction, inputSystem, PointerEventsResult,
  PointerEventType, Raycast, RaycastResult, Transform,
} from '@dcl/sdk/ecs'
import { main } from '../src/index'

test('Jump triggers and held state follow the scene action stream', async (t) => {
  const player = engine.PlayerEntity
  const jump = InputAction.IA_JUMP
  const down = PointerEventType.PET_DOWN
  const up = PointerEventType.PET_UP
  const dt = 1 / 60
  const zero = { x: 0, y: 0, z: 0 }
  Transform.create(player)
  Transform.create(engine.CameraEntity)
  main()

  let frame = 0
  let totalRuntime = 0
  let timestamp = 0
  let previousStepTime = 0
  let requested = zero
  let actual = zero
  async function step(seconds = dt, edges: PointerEventType[] = []) {
    frame++
    totalRuntime += seconds
    EngineInfo.createOrReplace(engine.RootEntity, { frameNumber: frame, tickNumber: frame, totalRuntime,
      totalRuntimeF64: totalRuntime, sceneHidden: false })
    AvatarMovementInfo.createOrReplace(player, { stepTime: seconds, previousStepTime,
      requestedVelocity: requested, actualVelocity: actual, externalVelocity: zero,
      activeAvatarLocomotionSettings: undefined, activeInputModifier: undefined, controlled: true, hidden: false })
    // The test world has a flat floor at y = 0.
    for (const [entity, ray, transform] of engine.getEntitiesWith(Raycast, Transform)) {
      if (ray.direction?.$case !== 'globalDirection' || ray.direction.globalDirection.y !== -1) continue
      const direction = { x: 0, y: -1, z: 0 }
      const globalOrigin = { x: 0, y: Transform.get(player).position.y + transform.position.y, z: 0 }
      const length = globalOrigin.y
      const hits = length <= ray.maxDistance
        ? [{ position: zero, globalOrigin, direction, normalHit: { x: 0, y: 1, z: 0 }, length }]
        : []
      RaycastResult.createOrReplace(entity, { globalOrigin, direction, hits, tickNumber: frame })
    }
    const commands = edges.map(state => ({ button: jump, state, hit: undefined, timestamp: ++timestamp, tickNumber: frame }))
    for (const command of commands) {
      PointerEventsResult.addValue(engine.RootEntity, command)
    }
    await engine.update(seconds)
    requested = { ...AvatarMovement.get(player).velocity! }
    const position = Transform.getMutable(player).position
    const y = Math.max(0, position.y + requested.y * seconds)
    actual = { ...requested, y: (y - position.y) / seconds }
    position.y = y
    previousStepTime = seconds
    return y
  }

  async function apexOver(frames: number) {
    let apex = Transform.get(player).position.y
    for (let i = 0; i < frames; i++) apex = Math.max(apex, await step())
    return apex
  }

  // Releases Jump and waits on the ground, so each case starts from the same state.
  async function stand() {
    if (inputSystem.isPressed(jump)) await step(dt, [up])
    await apexOver(120)
    assert.ok(Transform.get(player).position.y < 0.001, 'the avatar should stand on the ground')
  }

  await t.test('a jump pressed and released between updates launches once', async () => {
    await stand()
    await step(0.12, [down, up])
    assert.equal(inputSystem.isPressed(jump), false)
    assert.ok(await step() > 0, 'the released tap should have launched')
    const apex = await apexOver(100)
    assert.ok(apex >= 0.9 && apex <= 1.15, `the released tap should reach the short-jump apex, got ${apex}`)
    assert.ok(Transform.get(player).position.y < 0.001)
  })

  await t.test('a tap is not replayed on later updates without Jump events', async () => {
    await stand()
    await step(dt, [down, up])
    assert.ok(await apexOver(100) > 0.9, 'the tap should have launched')
    assert.ok([...PointerEventsResult.get(engine.RootEntity)].some(command => command.state === down),
      'the SDK should still keep the old press')
    assert.ok(await apexOver(60) < 0.001, 'the old press should not launch again')
  })

  await t.test('a release before a completed second tap adds the air jump once', async () => {
    await stand()
    await step(dt, [down])
    const heldApex = await apexOver(42)
    assert.ok(heldApex >= 1.9 && heldApex <= 2.1, `one held jump should reach 2 m, got ${heldApex}`)
    await step(dt, [up, down, up])
    assert.equal(inputSystem.isPressed(jump), false)
    const secondApex = await apexOver(37)
    assert.ok(secondApex > 2.5, `the new press should have used the air jump, got ${secondApex}`)
  })

  await t.test('a held Jump released and pressed again in one frame adds the air jump', async () => {
    await stand()
    await step(dt, [down])
    await apexOver(42)
    // the engine sends a frame's presses before its releases
    await step(dt, [down, up])
    assert.equal(inputSystem.isPressed(jump), false)
    const secondApex = await apexOver(37)
    assert.ok(secondApex > 2.5, `the new press should have used the air jump, got ${secondApex}`)
  })

  await t.test('a second button bound to Jump adds the air jump while the first is held', async () => {
    await stand()
    await step(dt, [down])
    await apexOver(42)
    await step(dt, [down])
    assert.equal(inputSystem.isPressed(jump), true)
    const secondApex = await apexOver(37)
    assert.ok(secondApex > 2.5, `the second button should have used the air jump, got ${secondApex}`)
  })

  await t.test('a released tap after two jumps leaves the glider closed', async () => {
    const gliding = () => /Gliding/.test(AvatarMovement.get(player).animation?.src ?? '')
    await stand()
    await step(dt, [down])
    await apexOver(17)
    await step(dt, [up])
    await step(dt, [down])
    await step(dt, [up])
    // past JUMP_TO_GLIDE_TIME, so only the release keeps the glider closed
    assert.ok(await apexOver(38) > 2.5, 'both jumps should be spent')
    await step(dt, [down, up])
    for (let i = 0; i < 10; i++) {
      await step()
      assert.equal(gliding(), false)
    }
    await step(dt, [down])
    await apexOver(10)
    assert.ok(gliding(), 'holding Jump from here should open the glider')
  })

  await t.test('a press, release and new hold in one long update launches only once', async () => {
    await stand()
    await step(0.20, [down, up, down])
    assert.equal(inputSystem.isPressed(jump), true)
    const apex = await apexOver(55)
    assert.ok(apex >= 1.8 && apex <= 2.2, `one held jump should reach about 2 m, got ${apex}`)
  })
})
