import { useId } from 'react'
import { GeneralLive } from '../../../foundations/icons'
import { DayCard, LiveNowPlaceCard } from './cards'
import type { LiveEventCardProps, LivePlaceCardProps } from './types'
import { Rail } from './Rail'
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
          <LiveNowPlaceCard {...fallback} priority />
        </div>
      )
  if (!slides) return null
  return (
    <section className={styles.root} aria-labelledby={titleId}>
      <h2 id={titleId} className={styles.title}>
        <GeneralLive size={28} aria-hidden="true" className={styles.icon} />
        {text('Live Now')}
      </h2>
      <Rail
        label={text('Live Now')}
        previousLabel={text('Show previous live events')}
        nextLabel={text('Show next live events')}
        count={cards.length || 1}
        trackClassName={styles.track}
      >
        {slides}
      </Rail>
    </section>
  )
}

export { LiveNow }
