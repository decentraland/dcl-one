export interface GroundInput {
  right: number
  forward: number
  cameraYaw: number
  walk: boolean
  sprint: boolean
}

export interface GroundState {
  x: number
  z: number
  vx: number
  vz: number
  yaw: number
}

export interface GroundController {
  // X/Z use spawn-relative metres, velocity uses m/s, yaw is in degrees.
  // Camera yaw and facing both use +Z at 0° and +X at 90°.
  reset(cameraYaw: number): Readonly<GroundState>
  // Advance exactly one native step. The returned state may be reused.
  step(input: Readonly<GroundInput>): Readonly<GroundState>
}

export type ReadGroundAsset = (name: string) => Promise<Uint8Array<ArrayBuffer>>

export interface GroundControllerPort {
  id: string
  title: string
  hz: number
  create(readAsset: ReadGroundAsset): GroundController | Promise<GroundController>
}
