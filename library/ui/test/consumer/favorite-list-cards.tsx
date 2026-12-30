import { createRoot } from 'react-dom/client'
import { ShopFavoriteLists, ShopThumbnailImage, type ShopFavoriteListCardData } from '@dcl/one-ui'
import '../../foundations/foundations.css'

/** A preview as the web Shop draws it: a resized source that falls back to the original. */
const picture = (id: string, resized = '/thumb.svg') => ({
  id,
  rarity: 'epic',
  picture: <ShopThumbnailImage src={resized} fallbackSrc="/thumb.svg" alt="" data-preview={id} />
})

const row = (
  id: string,
  count: number,
  over: Partial<ShopFavoriteListCardData> = {}
): ShopFavoriteListCardData => ({
  id,
  name: `List ${id}`,
  description: 'A few items',
  isPrivate: count % 2 === 0,
  itemsCount: count,
  href: `#${id}`,
  previews: Array.from({ length: count }, (_, i) => picture(`${id}-${i}`)),
  ...over
})

const rows = [
  row('l0', 0),
  row('l1', 1),
  row('l2', 2),
  row('l3', 3),
  row('l4', 4, {
    previews: [
      picture('l4-0'),
      picture('l4-missing', '/resized-missing.png'),
      picture('l4-2'),
      picture('l4-3')
    ]
  }),
  row('long', 4, {
    name: 'A list with a name far too long to fit on one line of its card at any width',
    description:
      'A description long enough to need more than two lines on every card, so the card has to cut it after its second line and keep the grid even, whatever the list holds.'
  })
]

createRoot(document.getElementById('root')!).render(
  <main style={{ padding: 16, background: 'var(--dcl-neutrals-shadow)' }}>
    <ShopFavoriteLists onCreate={() => {}} loading={false} error={null} rows={rows} />
  </main>
)
