import { useEffect, useRef, useSyncExternalStore } from 'react'
import { Button } from '../../../components/Button/Button'
import { PlaceCardSlot } from './cards/PlaceCardSlot'
import type { PlaceCardData, PlaceCardHandlers, PlaceCardLabels } from './cards/types'
import styles from './PlaceGrid.module.css'

type PlaceGridProps = {
  cards: readonly PlaceCardData[]
  labels: PlaceCardLabels
  skeletons?: number
  label: string
} & PlaceCardHandlers

function PlaceGrid({
  cards,
  labels,
  skeletons = 0,
  label,
  onOpen,
  onJumpIn,
  renderActions
}: PlaceGridProps) {
  return (
    <ul className={styles.grid} aria-label={label} aria-busy={skeletons > 0 || undefined}>
      {cards.map((card) => (
        <PlaceCardSlot
          key={card.id}
          card={card}
          labels={labels}
          renderActions={renderActions}
          onOpen={onOpen}
          onJumpIn={onJumpIn}
        />
      ))}
      {Array.from({ length: skeletons }, (_, index) => (
        <PlaceCardSlot key={`skeleton-${index}`} skeleton />
      ))}
    </ul>
  )
}

type PlacesMessageProps = {
  message: string
  tone?: 'info' | 'alert'
  action?: { label: string; onClick: () => void }
}

function PlacesMessage({ message, tone = 'info', action }: PlacesMessageProps) {
  return (
    <div className={styles.message}>
      <p className={styles.messageText} role={tone === 'alert' ? 'alert' : undefined}>
        {message}
      </p>
      {action ? (
        <Button size="lg" onClick={action.onClick}>
          {action.label}
        </Button>
      ) : null}
    </div>
  )
}

type LoadMoreProps = {
  hasMore: boolean
  loading: boolean
  onLoadMore: () => void
  loadingLabel: string
  loadMoreLabel: string
}

const subscribeCapability = () => () => {}

function LoadMore({ hasMore, loading, onLoadMore, loadingLabel, loadMoreLabel }: LoadMoreProps) {
  const sentinel = useRef<HTMLDivElement>(null)
  const latest = useRef(onLoadMore)
  useEffect(() => {
    latest.current = onLoadMore
  })
  const observable = useSyncExternalStore(
    subscribeCapability,
    () => typeof IntersectionObserver !== 'undefined',
    () => false
  )

  useEffect(() => {
    const node = sentinel.current
    if (!node || !hasMore || loading || !observable) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) latest.current()
      },
      { rootMargin: '600px 0px' }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [hasMore, loading, observable])

  return (
    <div ref={sentinel} className={styles.sentinel}>
      {loading ? <span className={styles.spinner} aria-hidden="true" /> : null}
      <span role="status" className={styles.visuallyHidden}>
        {loading ? loadingLabel : ''}
      </span>
      {hasMore && !loading && !observable ? (
        <Button size="lg" variant="secondary" onClick={onLoadMore}>
          {loadMoreLabel}
        </Button>
      ) : null}
    </div>
  )
}

export { LoadMore, PlaceGrid, PlacesMessage }
export type { LoadMoreProps, PlaceGridProps, PlacesMessageProps }
