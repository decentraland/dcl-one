// url=<DCL_FIGMA_FILE>?node-id=16872-385
// source=components/PriceRange/PriceRange.tsx
// component=PriceRange
// contract=1
import figma from 'figma'
const instance = figma.selectedInstance
// Only product=web is built; the component is fluid, so both viewports are the same code.
const product = instance.getEnum('product', { web: '', explorer: ' {/* product=explorer is not built yet */}' })
const viewport = instance.getEnum('viewport', { desktop: '', mobile: '' })
export default {
  example: figma.tsx`<PriceRange min={min} max={max} to="to" slider={slider} ends={ends} />${product}${viewport}`,
  imports: ["import { PriceRange } from '@dcl/one-ui'"],
  id: 'PriceRange',
  metadata: { nestable: true }
}
