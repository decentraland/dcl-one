// url=<DCL_FIGMA_FILE>?node-id=15599-31680
// source=components/NavProfileButton/NavProfileButton.tsx
// component=NavProfileButton
// contract=1

// Hand-written component: the avatar disc alone. The caller owns the button and the menu, whose layout (`variant`) and
// open state (`state`) have no prop here, so both stay unmapped and the resolver reports them.
import figma from 'figma'

export default {
  example: figma.tsx`<NavProfileButton fallbackSrc="/logo.svg" />`,
  imports: ["import { NavProfileButton } from '@dcl/one-ui'"],
  id: 'nav-profile-button',
  metadata: { nestable: true }
}
