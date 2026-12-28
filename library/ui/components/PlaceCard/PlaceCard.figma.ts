// url=<DCL_FIGMA_FILE>?node-id=16189-2716
// source=components/PlaceCard/PlaceCard.tsx
// component=PlaceCard
// contract=1

// Hand-written component: viewport is CSS media queries, so neither value adds a prop. The card is the design's `below` layout at `lg`: the overlay and
// horizontal layouts and the small size have no prop, so `layout` and `size` stay unmapped and the resolver reports
// them. The empty add tile (`add`, `add-hover`) is not a place card, so those states are refused.
import figma from 'figma'
const instance = figma.selectedInstance

const product = instance.getEnum('product', { web: '', explorer: ' product="explorer"' })
const access = instance.getEnum('access', {
  public: '',
  private: ' access="private"',
  'no-access': ' access="no-access" accessLabel={accessLabel}',
  password: ' access="password" accessAction={accessAction}'
})
const state = instance.getEnum('state', { default: '', hover: '', loading: ' loading' })
const viewport = instance.getEnum('viewport', { desktop: '', mobile: '' })
const titleLayer = instance.findText('Place name')
const title = titleLayer.type === 'TEXT' ? titleLayer.textContent : ''
const coordsLayer = instance.findText('0,0')
const coords = coordsLayer.type === 'TEXT' ? coordsLayer.textContent : ''

export default {
  example: figma.tsx`<PlaceCard${product}${access}${state}${viewport} title="${title}" coords="${coords}" href={href} jumpHref={jumpHref} image={image} players={players} creator={creator} />`,
  imports: ["import { PlaceCard } from '@dcl/one-ui'"],
  id: 'place-card'
}
