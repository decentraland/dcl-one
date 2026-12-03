// url=<DCL_FIGMA_FILE>?node-id=16726-149
// source=components/PaginationDots/PaginationDots.tsx
// component=PaginationDots
// contract=1
import figma from 'figma'
const instance = figma.selectedInstance

const type = instance.getEnum('type', { dots: '' })

export default {
  example: figma.tsx`<PaginationDots count={count} current={currentPage} onSelect={onSelect}${type} />`,
  imports: ["import { PaginationDots } from '@dcl/one-ui'"],
  id: 'pagination-carrousel'
}
