import type { SimpleCore } from './simple-core.mjs'

export interface HoldenCore extends SimpleCore {
  readonly HEAP32: Int32Array
  _set_learned(value: number): void
  _skeleton(): number
}
export default function createHolden(): Promise<HoldenCore>
