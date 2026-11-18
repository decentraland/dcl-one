// AssemblyScript side of the `@dcl/sdk/movement` contract types.
import { Vector3 } from './math'

export type AnimationName = string

export class MovementInput__move { x: f64 = 0; y: f64 = 0 }
export class MovementInput {
  move: MovementInput__move = new MovementInput__move()
  cameraYaw: f64 = 0
  jump: bool = false
  sprint: bool = false
  walk: bool = false
  jetpack: bool = false
}
export class Zone {
  kind: string = 'boost'
  center: Vector3 = new Vector3()
  radius: f64 = 0
  strength: f64 = 0
}
export class WorldObservation {
  position: Vector3 = new Vector3()
  velocity: Vector3 = new Vector3()
  grounded: bool = false
  groundNormal: Vector3 = new Vector3()
  platformVelocity: Vector3 | null = null
  zones: Array<Zone> = []
}
export class MovementIntent {
  velocity: Vector3 = new Vector3()
  yaw: f64 = 0
  animation: AnimationName = 'idle'
}
