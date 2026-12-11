import { useId } from 'react'
import { PagedRail } from '../../../components/PagedRail/PagedRail'
import { GeneralLive } from '../../../foundations/icons'
import { DayCard } from './cards'
import type { LiveEventCardProps, LivePlaceCardProps } from './types'
import { useEventsCopy } from './locale'
import styles from './LiveNow.module.css'

/**
 * Currently running events. When none qualifies, the `fallback` place (Genesis Plaza) takes the rail
 * alone; with neither, the section is hidden.
 */
function LiveNow({
  cards,
  fallback
}: {
  cards: readonly LiveEventCardProps[]
  fallback?: LivePlaceCardProps
}) {
  const { text } = useEventsCopy()
  const titleId = useId()
  const slides = cards.length
    ? cards.map((card, index) => (
        <div key={card.id} className={styles.slide}>
          <DayCard {...card} live priority={index === 0} />
        </div>
      ))
    : fallback && (
        <div className={styles.slide}>
          <DayCard {...fallback} live={false} placeFallback priority />
        </div>
      )
  if (!slides) return null
  return (
    <section className={styles.root} aria-labelledby={titleId}>
      <h2 id={titleId} className={styles.title}>
        <GeneralLive size={28} aria-hidden="true" className={styles.icon} />
        {text('Live Now')}
      </h2>
      {/* Room in the clip for the cards' hover lift and glow: 24px above, 16px at each side and below. */}
      <PagedRail
        pagination="dots"
        perPage="fit"
        gap={16}
        bleed={16}
        bleedTop={24}
        bleedEnd={16}
        keepPage
        className={styles.rail}
        previousLabel={text('Show previous live events')}
        nextLabel={text('Show next live events')}
        dotsLabel={text('{section} pages', { section: text('Live Now') })}
        pageLabel={(page, pages) => text('Page {page} of {pages}', { page, pages })}
      >
        {slides}
      </PagedRail>
    </section>
  )
}

export { LiveNow }
