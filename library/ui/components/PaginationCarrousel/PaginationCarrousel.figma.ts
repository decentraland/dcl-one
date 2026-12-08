// url=<DCL_FIGMA_FILE>?node-id=16726-149
// source=components/PaginationCarrousel/PaginationCarrousel.tsx
// component=PaginationCarrousel
// contract=1
import figma from 'figma'
const instance = figma.selectedInstance

// `dots`: a row of dots. `controls`: a NavArrow on each side of the dots in one pill. A rail of cards with this
// pager is PagedRail's `pagination` prop.
const type = instance.getEnum('type', {
  dots: ' type="dots"',
  controls:
    ' type="controls" previousLabel={previousLabel} nextLabel={nextLabel} onPrevious={onPrevious} onNext={onNext}'
})

export default {
  example: figma.tsx`<PaginationCarrousel${type} count={count} current={current} onSelect={onSelect} />`,
  imports: ["import { PaginationCarrousel } from '@dcl/one-ui'"],
  id: 'pagination-carrousel'
}
