// HintsButton — the shared HintsButton. While its list is open it is a cancel layer, so the engine's Cancel action
// (key or gamepad) closes it.

import { HintsButton as SharedHintsButton, type Hint, type HintsButtonProps } from '@dcl/one-ui'
import { registerCancelLayer } from '@explorer-core/lib/cancelLayers'

export type { Hint }

export function HintsButton(props: Omit<HintsButtonProps, 'icon' | 'whileOpen'>): React.JSX.Element {
  return <SharedHintsButton {...props} whileOpen={registerCancelLayer} />
}
