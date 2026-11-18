// Hypothetical `@dcl/sdk/movement` contract types (ours, not the creator's).
import type { Vector3 } from '@dcl/sdk/math'

export type AnimationName = 'idle' | 'walk' | 'jog' | 'run' | 'jump' | 'fall' | 'jetpack'

export interface MovementInput {
  move: { x: number; y: number }
  cameraYaw: number
  jump: boolean
  sprint: boolean
  walk: boolean
  jetpack: boolean
}

export interface Zone {
  kind: 'boost' | 'water'
  center: Vector3
  radius: number
  strength: number
}

export interface WorldObservation {
  position: Vector3
  velocity: Vector3
  grounded: boolean
  groundNormal: Vector3
  platformVelocity?: Vector3
  zones: readonly Zone[]
}

export interface MovementIntent {
  velocity: Vector3
  yaw: number
  animation: AnimationName
}
