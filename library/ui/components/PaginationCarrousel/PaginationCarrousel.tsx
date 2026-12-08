import type { Ref } from 'react'
import { NavArrow } from '../NavArrow/NavArrow'
import { PaginationDots } from '../PaginationDots/PaginationDots'
import styles from './PaginationCarrousel.module.css'

type PaginationCarrouselCommonProps = {
  /** How many pages there are. Nothing renders for one page or none. */
  count: number
  /** The page in view, counted from zero. */
  current: number
  /** Called with the page a dot stands for, counted from zero. */
  onSelect: (page: number) => void
  /** The dots' accessible name. With one, the dots are a named group. */
  label?: string
  /** A dot's accessible name, from its page counted from one. "Go to slide N" by default. */
  pageLabel?: (page: number, count: number) => string
  className?: string
}

type PaginationCarrouselDotsProps = PaginationCarrouselCommonProps & {
  type: 'dots'
  onPrevious?: never
  onNext?: never
  previousLabel?: never
  nextLabel?: never
  loop?: never
  previousRef?: never
  nextRef?: never
}

type PaginationCarrouselControlsProps = PaginationCarrouselCommonProps & {
  type: 'controls'
  onPrevious: () => void
  onNext: () => void
  previousLabel: string
  nextLabel: string
  /** A carousel that wraps keeps both arrows enabled; otherwise each turns disabled at its end. */
  loop?: boolean
  previousRef?: Ref<HTMLButtonElement>
  nextRef?: Ref<HTMLButtonElement>
}

export type PaginationCarrouselProps = PaginationCarrouselDotsProps | PaginationCarrouselControlsProps

/**
 * Figma's `pagination-carrousel`: `dots` is a row of PaginationDots, `controls` puts a NavArrow on each side of the
 * dots in one pill. The dots use PaginationDots' `lobby` appearance, so each target is 24px square.
 */
export function PaginationCarrousel(props: PaginationCarrouselProps) {
  const { count, current, onSelect, label, pageLabel, className } = props
  if (!(count > 1)) return null
  const dots = (
    <PaginationDots
      appearance="lobby"
      count={count}
      current={current}
      onSelect={onSelect}
      label={label}
      pageLabel={pageLabel}
    />
  )
  if (props.type === 'dots') {
    return (
      <div className={[styles.root, className].filter(Boolean).join(' ')} data-type="dots">
        {dots}
      </div>
    )
  }
  const { onPrevious, onNext, previousLabel, nextLabel, loop = false, previousRef, nextRef } = props
  return (
    <div className={[styles.root, className].filter(Boolean).join(' ')} data-type="controls">
      <div className={styles.pill}>
        <NavArrow
          ref={previousRef}
          direction="left"
          aria-label={previousLabel}
          disabled={!loop && current <= 0}
          onClick={onPrevious}
        />
        <div className={styles.dots}>{dots}</div>
        <NavArrow
          ref={nextRef}
          direction="right"
          aria-label={nextLabel}
          disabled={!loop && current >= count - 1}
          onClick={onNext}
        />
      </div>
    </div>
  )
}
