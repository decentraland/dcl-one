import type { GroundControllerPort } from './contract.ts'
import { decodeKinemaLocomotion } from './kinema/asset.ts'
import { createKinemaMatcher } from './kinema/matcher.ts'
import { createKinemaQueryPose } from './kinema/query-pose.ts'
import { kinemaInputHz } from './kinema/root-motor.ts'

export { createKinemaGroundMotor, createKinemaIntent, kinemaInputHz } from './kinema/root-motor.ts'
export type { KinemaRootDelta } from './kinema/root-motor.ts'

export const kinemaLocomotionAsset = 'locomotion.bin'

export const kinemaPort: GroundControllerPort = {
  id: 'kinema',
  title: 'Kinema · Locomotion Demo',
  hz: kinemaInputHz,
  async create(readAsset) {
    const { matcher, pose } = decodeKinemaLocomotion(await readAsset(kinemaLocomotionAsset))
    return createKinemaMatcher(matcher, createKinemaQueryPose(pose))
  },
}
