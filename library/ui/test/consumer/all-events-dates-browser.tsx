import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { AllEvents, type AllEventsDay } from '@dcl/one-ui'
import '../../foundations/foundations.css'

// All Events paged the way the Events page pages it: two full pages and a single final day, so Previous is disabled on
// the first page and Next on the last. The fields around it hold a focus that is not the date bar's.
const PAGE = 5
const LAST = 2 * PAGE

function Host() {
  const [offset, setOffset] = useState(0)
  const days: AllEventsDay[] = Array.from({ length: offset === LAST ? 1 : PAGE }, (_, index) => ({
    key: `day-${offset + index}`,
    label: `Day ${offset + index}`,
    fullLabel: `Day ${offset + index}`,
    isToday: offset + index === 0,
    cards:
      offset === LAST
        ? [
            {
              id: 'final-event',
              title: 'An event on the last day of the range',
              href: '/events?id=final-event',
              live: false,
              image: null,
              time: { label: 'At noon', dateTime: '2026-11-29T12:00:00Z' }
            }
          ]
        : []
  }))
  return (
    <AllEvents
      days={days}
      pageSize={PAGE}
      layout="columns"
      canGoBack={offset > 0}
      canGoForward={offset < LAST}
      onPrevious={() => setOffset(Math.max(0, offset - PAGE))}
      onNext={() => setOffset(Math.min(LAST, offset + PAGE))}
    />
  )
}

createRoot(document.getElementById('root')!).render(
  <div style={{ display: 'grid', gap: 40, padding: 60, width: 1200 }}>
    <input aria-label="Before" />
    <Host />
    <input aria-label="After" />
  </div>
)
