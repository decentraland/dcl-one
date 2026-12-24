// url=<DCL_FIGMA_FILE>?node-id=15599-30557
// source=components/NavMenuTab/NavMenuTab.tsx
// component=NavMenuTab
// contract=1

// Hand-written component: hover is CSS, and Figma's pressed is drawn the same. The caller owns the tab's text and the
// menu Figma opens under it, which every tab but learn has. The tab has one padding, so `size` stays unmapped and the resolver reports it.
import figma from 'figma'
const instance = figma.selectedInstance

const tab = instance.getEnum('tab', {
  discover: ' hasMenu',
  shop: ' hasMenu',
  create: ' hasMenu',
  learn: ''
})
const state = instance.getEnum('state', { default: '', hover: '', pressed: '' })

export default {
  example: figma.tsx`<NavMenuTab href={href} label={label}${tab}${state} />`,
  imports: ["import { NavMenuTab } from '@dcl/one-ui'"],
  id: 'nav-menu-tab',
  metadata: { nestable: true }
}
