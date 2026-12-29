// url=<DCL_FIGMA_FILE>?node-id=17520-2556
// source=components/NavCreditsBalance/NavCreditsBalance.tsx
// component=NavCreditsBalance
// contract=1

// Hand-written component: hover is CSS, but pressed has no look of its own (Figma draws a white border), so `state`
// stays unmapped and the resolver reports it.
import figma from 'figma'

export default {
  example: figma.tsx`<NavCreditsBalance href="/shop/credits" label="30" />`,
  imports: ["import { NavCreditsBalance } from '@dcl/one-ui'"],
  id: 'nav-credits-balance',
  metadata: { nestable: true }
}
