
import { pressedWith } from '@dcl/one-ui'

export { pressedWith, type PressedWith } from '@dcl/one-ui'

export function releasePointerFocus(event: React.MouseEvent<HTMLElement>): void {
  if (pressedWith(event) === 'pointer') event.currentTarget.blur()
}
