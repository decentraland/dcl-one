import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { PaginationDots, type PaginationDotsProps } from '@dcl/one-ui'
import { CatchTheVibe } from '../../apps/sites/home/CatchTheVibe'
import { WhatsOn } from '../../apps/sites/home/WhatsOn'
import { WeeklyRituals } from '../../apps/sites/home/WeeklyRituals'
import '@dcl/one-ui/foundations.css'

function Row({
  id,
  appearance,
  spacing,
  tone
}: { id: string } & Pick<PaginationDotsProps, 'appearance' | 'spacing' | 'tone'>) {
  const [page, setPage] = useState(1)
  return (
    <div id={id} style={{ padding: 24 }}>
      <PaginationDots
        appearance={appearance}
        spacing={spacing}
        tone={tone}
        count={4}
        current={page}
        onSelect={setPage}
        label={id}
      />
    </div>
  )
}

const image = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='
const cards = ['First', 'Second', 'Third'].map((title) => ({
  id: title,
  title,
  href: '#',
  image,
  mobileImage: image
}))

const labels = {
  previous: 'Previous slide',
  next: 'Next slide',
  goTo: (page: number) => `Go to slide ${page}`,
  position: (page: number, total: number) => `Slide ${page} of ${total}`
}

createRoot(document.getElementById('root')!).render(
  <main style={{ background: '#161518' }}>
    <Row id="default" appearance="default" />
    <Row id="lobby" appearance="lobby" />
    <Row id="yellow" appearance="lobby" tone="yellow" />
    <Row id="plain" appearance="plain" />
    <Row id="wide" appearance="plain" spacing="wide" />
    <div id="weekly-rituals">
      <WeeklyRituals title="Your Weekly Rituals" cards={cards} labels={labels} />
    </div>
    <div id="single-ritual">
      <WeeklyRituals title="Single ritual" cards={cards.slice(0, 1)} labels={labels} />
    </div>
    <div id="catch-the-vibe">
      <CatchTheVibe
        title="Catch the Vibe"
        items={cards.map(({ id, image }) => ({
          id,
          image,
          video: '/clip.mp4',
          creator: { name: id }
        }))}
        labels={{
          play: 'Play',
          pause: 'Pause',
          mute: 'Mute',
          unmute: 'Unmute',
          seek: 'Seek video',
          loading: 'Loading video'
        }}
        carouselLabels={labels}
      />
    </div>
    <div id="jump-into">
      <WhatsOn
        title="Jump Into What’s Happening"
        cards={cards}
        labels={{ live: 'Live', by: 'By', jumpIn: 'Jump In' }}
        carouselLabels={labels}
        viewAll={{ label: 'View all', href: '/events' }}
      />
    </div>
  </main>
)
