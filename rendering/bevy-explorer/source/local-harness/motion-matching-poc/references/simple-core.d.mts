export interface SimpleCore {
  readonly HEAPF32: Float32Array
  readonly FS: {
    mkdir(path: string): void
    writeFile(path: string, bytes: Uint8Array, options: { canOwn: boolean }): void
    unlink(path: string): void
  }
  _initialize(): number
  _reset(yaw: number): void
  _state(): number
  _orientations(): number
  _debug_path(): number
  _set_option(index: number, value: number): void
  _step(x: number, z: number, run: number, strafe: number, cameraYaw: number): void
}
export default function createSimple(): Promise<SimpleCore>
