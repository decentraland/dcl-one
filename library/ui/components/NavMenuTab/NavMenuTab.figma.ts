// url=<DCL_FIGMA_FILE>?node-id=15599-30557
// source=components/NavMenuTab/NavMenuTab.tsx
// component=NavMenuTab
// contract=1

// Hand-written component: hover is CSS, and Figma's pressed is drawn the same. The caller owns the menu Figma opens
// under the tab. The tab has one padding, so `size` stays unmapped and the resolver reports it.
import figma from 'figma'
const instance = figma.selectedInstance

const tab = instance.getEnum('tab', {
  discover: ' label="Discover" hasMenu',
  shop: ' label="Shop" hasMenu',
  create: ' label="Create" hasMenu',
  learn: ' label="Learn"'
})
const state = instance.getEnum('state', { default: '', hover: '', pressed: '' })

export default {
  example: figma.tsx`<NavMenuTab href={href}${tab}${state} />`,
  imports: ["import { NavMenuTab } from '@dcl/one-ui'"],
  id: 'nav-menu-tab',
  metadata: { nestable: true }
}
