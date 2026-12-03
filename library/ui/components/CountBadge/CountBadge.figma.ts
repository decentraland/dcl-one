// url=<DCL_FIGMA_FILE>?node-id=17525-301
// source=components/CountBadge/CountBadge.tsx
// component=CountBadge
// contract=1
// states=count#17525:0
import figma from 'figma'
const instance = figma.selectedInstance

const type = instance.getEnum('type', { count: '' })
const size = instance.getEnum('size', { sm: 'xs' })

export default {
  example: figma.tsx`<CountBadge count={count} size="${size}"${type} />`,
  imports: ["import { CountBadge } from '@dcl/one-ui'"],
  id: 'notification-badge'
}
