// url=<DCL_FIGMA_FILE>?node-id=15599-32355
// source=components/NavNotificationsButton/NavNotificationsButton.tsx
// component=NavNotificationsButton
// contract=1
import figma from 'figma'
const instance = figma.selectedInstance

// Figma draws the panel open under both open and pressed.
const state = instance.getEnum('state', { open: 'open', pressed: 'open', closed: 'closed' })

export default {
  example: figma.tsx`<NavNotificationsButton state="${state}" />`,
  imports: ["import { NavNotificationsButton } from '@dcl/one-ui'"],
  id: 'nav-notifications-button',
  metadata: { nestable: true }
}
