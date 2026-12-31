/**
 * How a control was pressed: with a pointing device, or from the keyboard or a screen reader, which move the focus
 * into what the press opens. A pointer click counts its clicks (`detail` 1 or more); Enter or Space on a focused
 * control, and `click()`, count none. Chrome dispatches a screen reader's press (Narrator's or NVDA's Enter, UI
 * Automation's Invoke) as a click that counts one, with no input device behind it (`sourceCapabilities` null), where a
 * mouse, a pen or a touch always has one. Engines without `sourceCapabilities` use an observed pointerdown
 * when the caller tracks it, otherwise they fall back to the click count.
 */
export type PressedWith = 'pointer' | 'keyboard'

export function pressedWith(event: { detail: number; nativeEvent?: Event }, pointerDown?: boolean): PressedWith {
  if (event.detail === 0) return 'keyboard'
  const native = (event.nativeEvent ?? event) as Event & { sourceCapabilities?: unknown }
  if ('sourceCapabilities' in native) return native.sourceCapabilities === null ? 'keyboard' : 'pointer'
  return pointerDown === false ? 'keyboard' : 'pointer'
}

/** After a pointer click, drops the focus the click gave the control: the next Space or Enter is the game's. */
export function releasePointerFocus(event: { detail: number; nativeEvent?: Event; currentTarget: EventTarget & HTMLElement }): void {
  if (pressedWith(event) === 'pointer') event.currentTarget.blur()
}
