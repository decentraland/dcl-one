import { pontonGroundMotor } from '../ponton.ts'
import type { GroundControllerPort, GroundInput, GroundState } from './contract.ts'

const radians = Math.PI / 180

export const pontonPort: GroundControllerPort = {
  id: 'ponton',
  title: 'Ponton · ExampleThirdPerson',
  hz: 60,
  create() {
    const motor = pontonGroundMotor()
    const result: GroundState = { x: 0, z: 0, vx: 0, vz: 0, yaw: 0 }

    return {
      reset() {
        const { x, z, yaw } = motor.reset()
        result.x = x
        result.z = z
        result.vx = result.vz = 0
        result.yaw = yaw / radians
        return result
      },
      step(input: Readonly<GroundInput>) {
        const yaw = input.cameraYaw * radians
        const length = Math.max(1, Math.hypot(input.right, input.forward))
        const right = input.right / length, forward = input.forward / length
        const x = right * Math.cos(yaw) + forward * Math.sin(yaw)
        const z = forward * Math.cos(yaw) - right * Math.sin(yaw)
        const sample = motor.step(x, z)
        const { x: px, z: pz } = sample
        result.vx = (px - result.x) * pontonPort.hz
        result.vz = (pz - result.z) * pontonPort.hz
        result.x = px
        result.z = pz
        result.yaw = sample.yaw / radians
        return result
      },
    }
  },
}
