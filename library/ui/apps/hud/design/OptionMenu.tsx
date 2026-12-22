// OptionMenu — the shared OptionMenu. While open it is a cancel layer, so the engine's Cancel action closes it.

import { OptionMenu as SharedOptionMenu, type OptionMenuProps, type OptionSection } from '@dcl/one-ui'
import { registerCancelLayer } from '@explorer-core/lib/cancelLayers'

export type { OptionSection }

export function OptionMenu(props: Omit<OptionMenuProps, 'check' | 'whileOpen'>): React.JSX.Element {
  return <SharedOptionMenu {...props} whileOpen={registerCancelLayer} />
}
