import { TextDecoder } from '@dcl/sdk/text-codec'
import { emmDatabase, emmPlayer, type EmmMeta } from '../emm.ts'
import type { GroundControllerPort, GroundInput, GroundState } from './contract.ts'

const radians = Math.PI / 180

export const emmPort: GroundControllerPort = {
  id: 'emm',
  title: 'Environment-aware · Flat ground',
  hz: 60,
  async create(readAsset) {
    const [metadata, poses, features] = await Promise.all([
      readAsset('meta.json'),
      readAsset('poses.bin'),
      readAsset('features.bin'),
    ])
    const meta: EmmMeta = JSON.parse(new TextDecoder().decode(metadata))
    const player = emmPlayer(emmDatabase({ ...meta, circles: [] }, poses, features))
    const result: GroundState = { x: 0, z: 0, vx: 0, vz: 0, yaw: 0 }

    function sample() {
      const state = player.state
      result.x = state[0]
      result.z = state[1]
      result.vx = state[3]
      result.vz = state[4]
      result.yaw = state[2] / radians
      return result
    }

    return {
      reset() {
        player.reset()
        return sample()
      },
      step(input: Readonly<GroundInput>) {
        const yaw = input.cameraYaw * radians
        const length = Math.max(1, Math.hypot(input.right, input.forward))
        const right = input.right / length, forward = input.forward / length
        const x = right * Math.cos(yaw) + forward * Math.sin(yaw)
        const z = forward * Math.cos(yaw) - right * Math.sin(yaw)
        player.step(x, z, input.walk)
        return sample()
      },
    }
  },
}
