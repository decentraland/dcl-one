import { createRoot } from 'react-dom/client'
import { LiveNow } from '../../apps/sites/events/LiveNow'
import '../../foundations/foundations.css'

// Eight live cards: two desktop pages, each card covered by its JUMP IN link.
const cards = Array.from({ length: 8 }, (_, index) => ({
  id: `live-${index}`,
  title: `Live event ${index + 1}`,
  image: null,
  href: `/events?id=live-${index}`,
  creator: { name: 'Creator', href: '/profile/creator' },
  live: true,
  jumpIn: { href: '/play' }
}))

createRoot(document.getElementById('root')!).render(
  <main style={{ padding: '0 32px' }}>
    <LiveNow cards={cards} />
  </main>
)
