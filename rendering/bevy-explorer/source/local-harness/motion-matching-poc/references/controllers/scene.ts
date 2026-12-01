import { AvatarMovement, AvatarMovementInfo, engine, InputAction, inputSystem, Transform } from '@dcl/sdk/ecs'
import { Quaternion } from '@dcl/sdk/math'
import ReactEcs, { Label, ReactEcsRenderer, UiEntity } from '@dcl/sdk/react-ecs'
import { readFile } from '~system/Runtime'
import { assets, traceMovement } from './scene-assets.ts'
import { controllerPorts } from './registry.ts'
import type { GroundController, GroundInput, GroundState, ReadGroundAsset } from './contract.ts'

const down = { x: 0, y: -1, z: 0 }
const axis = (positive: InputAction, negative: InputAction) => Number(inputSystem.isPressed(positive)) - Number(inputSystem.isPressed(negative))

function assetReader(port: string): ReadGroundAsset {
  return async name => {
    const asset = assets.find(file => file.port === port && file.name === name)
    if (!asset) throw Error('Missing ground asset ' + port + '/' + name)
    const bytes = new Uint8Array(asset.bytes)
    for (let first = 0; first < asset.chunks; first += 4) {
      await Promise.all(Array.from({ length: Math.min(4, asset.chunks - first) }, async (_, j) => {
        const part = first + j, offset = part * asset.chunkBytes
        const { content } = await readFile({ fileName: 'data/' + asset.base + '-' + part + '.bin' })
        if (content.byteLength !== Math.min(asset.chunkBytes, bytes.length - offset)) throw Error('Incomplete ground asset ' + name)
        bytes.set(content, offset)
      }))
    }
    return bytes
  }
}

export function main() {
  const h = ReactEcs.createElement
  const white = { r: .93, g: .97, b: 1, a: 1 }
  const panel = { r: .04, g: .07, b: .11, a: .95 }
  const selectedColor = { r: .10, g: .34, b: .40, a: 1 }
  const velocity = { x: 0, y: 0, z: 0 }
  const input: GroundInput = { right: 0, forward: 0, cameraYaw: 0, walk: false, sprint: false }
  let expanded = false, loading = false
  let selected = 0, nextHeld = false, resetHeld = false
  let active: GroundController | undefined
  let state: Readonly<GroundState> | undefined
  let previous: { x: number, z: number } | undefined
  let remainder = 0, traceTick = -1
  let status = 'Loading'

  async function select(index: number) {
    if (loading || (active && selected === index)) return
    loading = true
    selected = index
    const port = controllerPorts[index]
    if (active) AvatarMovement.deleteFrom(engine.PlayerEntity)
    active = undefined
    state = previous = undefined
    status = 'Loading ' + port.title
    try {
      active = await port.create(assetReader(port.id))
      status = port.title
      console.log('[mm-ground-lab] ready ' + port.id)
    } catch (error) {
      status = 'Could not load ' + port.title
      console.error('[mm-ground-lab] ' + status + ' ' + String(error))
    } finally {
      loading = false
    }
  }

  function button(label: string, action: () => void, color = panel) {
    return h(UiEntity, { uiTransform: { width: '100%', height: 34, justifyContent: 'center', pointerFilter: 'block' },
      uiBackground: { color }, onMouseDown: action }, h(Label, { value: label, color: white, fontSize: 14 }))
  }
  ReactEcsRenderer.setUiRenderer(() => h(UiEntity, {
    uiTransform: { positionType: 'absolute', position: { top: 48, right: 282 }, width: 246, flexDirection: 'column', pointerFilter: 'none' },
  },
  h(UiEntity, { uiTransform: { width: '100%', height: 32, justifyContent: 'center' }, uiBackground: { color: panel } },
    h(Label, { value: status, color: white, fontSize: 13 })),
  button(expanded ? 'DEBUG  −' : 'DEBUG  +', () => { expanded = !expanded }),
  expanded && h(UiEntity, { uiTransform: { width: '100%', padding: 8, flexDirection: 'column' }, uiBackground: { color: panel } },
    ...controllerPorts.map((port, index) => button(port.title, () => void select(index), index === selected ? selectedColor : panel)),
    h(Label, { value: 'Ground movement · WASD · E switch · F reset', color: white, fontSize: 12 }))))

  void select(0)
  engine.addSystem(dt => {
    const next = inputSystem.isPressed(InputAction.IA_PRIMARY)
    const reset = inputSystem.isPressed(InputAction.IA_SECONDARY)
    if (next && !nextHeld && !loading) void select((selected + 1) % controllerPorts.length)
    const resetPressed = reset && !resetHeld
    nextHeld = next
    resetHeld = reset
    if (!active) return
    const player = Transform.getOrNull(engine.PlayerEntity)
    const camera = Transform.getOrNull(engine.CameraEntity)
    const info = AvatarMovementInfo.getOrNull(engine.PlayerEntity)
    if (!player || !camera || !info) return
    const { x, z } = player.position
    input.cameraYaw = Quaternion.toEulerAngles(camera.rotation).y
    input.right = axis(InputAction.IA_RIGHT, InputAction.IA_LEFT)
    input.forward = axis(InputAction.IA_FORWARD, InputAction.IA_BACKWARD)
    input.walk = inputSystem.isPressed(InputAction.IA_WALK)
    input.sprint = inputSystem.isPressed(InputAction.IA_MODIFIER)
    if (!state || resetPressed || (previous && Math.hypot(x - previous.x, z - previous.z) > 3)) {
      state = active.reset(input.cameraYaw)
      remainder = 0
      traceTick = -1
    }
    previous = { x, z }
    const port = controllerPorts[selected]
    const hz = port.hz
    const elapsed = info.previousStepTime || info.stepTime || dt
    remainder = Math.min(.25, remainder + elapsed)
    const steps = Math.floor((remainder + 1e-8) * hz)
    remainder = Math.max(0, remainder - steps / hz)
    for (let i = 0; i < steps; i++) state = active.step(input)

    velocity.x = state.vx
    velocity.z = state.vz
    const orientation = ((-state.yaw % 360) + 360) % 360
    AvatarMovement.createOrReplace(engine.PlayerEntity, { velocity, groundDirection: down, orientation })
    if (traceMovement && steps) {
      if (traceTick < 0 && (input.right || input.forward)) traceTick = 0
      if (traceTick >= 0) {
        traceTick += steps
        const sample = [input.right, input.forward, Number(input.walk), Number(input.sprint), input.cameraYaw]
        const row = [Date.now(), traceTick, steps, ...sample, elapsed, state.x, state.z, state.vx, state.vz,
          orientation, velocity.x, velocity.z, Array.from({ length: steps }, () => sample)]
        console.log('[mm-ground-lab-step] ' + JSON.stringify([port.id, row]))
      }
    }
  })
}
