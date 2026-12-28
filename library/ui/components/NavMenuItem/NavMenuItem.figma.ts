// url=<DCL_FIGMA_FILE>?node-id=15599-30646
// source=components/NavMenuItem/NavMenuItem.tsx
// component=NavMenuItem
// contract=1
import figma from 'figma'
const instance = figma.selectedInstance

// Hover is CSS, so neither value adds a prop.
const state = instance.getEnum('state', { default: '', hover: '' })

export default {
  example: figma.tsx`<NavMenuItem href="/whats-on" label="What's On"${state} />`,
  imports: ["import { NavMenuItem } from '@dcl/one-ui'"],
  id: 'nav-menu-item',
  metadata: { nestable: true }
}
