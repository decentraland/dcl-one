import { createRoot } from 'react-dom/client'
import { WeeklyRituals } from '../../apps/sites/home/WeeklyRituals'
import '../../foundations/foundations.css'

// Plain white artwork, so a screenshot tells a card from the section's purple background.
const white =
  'data:image/svg+xml,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="750" height="370"><rect width="750" height="370" fill="white"/></svg>'
  )

const cards = ['monday', 'tuesday', 'wednesday'].map((day) => ({
  id: day,
  title: `Ritual on ${day}`,
  href: `/events?id=${day}`,
  image: white,
  mobileImage: white
}))

const labels = {
  previous: 'Previous ritual',
  next: 'Next ritual',
  goTo: (slide: number) => `Go to ritual ${slide}`,
  position: (slide: number, total: number) => `${slide} of ${total}`
}

createRoot(document.getElementById('root')!).render(
  <div style={{ margin: -8 }}>
    <WeeklyRituals title="Your Weekly Rituals" cards={cards} labels={labels} />
  </div>
)
