
export type PressedWith = 'pointer' | 'keyboard'

export function pressedWith(e: { detail: number }): PressedWith {
  return e.detail === 0 ? 'keyboard' : 'pointer'
}
