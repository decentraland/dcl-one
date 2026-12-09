import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode
} from 'react'
import { Button } from '../../../components/Button/Button'
import { CarrouselControls } from '../../../components/PagedRail/PagedRail'
import { PaginationDots } from '../../../components/PaginationDots/PaginationDots'
import { useMediaQuery } from '../../../hooks/useMediaQuery'
import { GeneralLeftArrow, GeneralRightArrow } from '../../../foundations/icons'
import styles from './Carousel.module.css'

type CarouselLabels = {
  previous: string
  next: string
  goTo: (slide: number) => string
  position: (slide: number, total: number) => string
}
type CarouselProps<T> = {
  items: readonly T[]
  getKey: (item: T) => string
  renderSlide: (item: T, peek: boolean) => ReactNode
  labelledBy: string
  labels: CarouselLabels
  className?: string
  slideClassName?: string
  /** Source's weekly carousel uses 4000ms; video clips stay manual. */
  autoplayDelay?: number
}
const SWIPE_THRESHOLD_PX = 50
const TRANSITION_MS = 400
const REDUCED_MOTION = '(prefers-reduced-motion: reduce)'
// Source's useDesktopMediaQuery, as the arrows' breakpoint in Carousel.module.css.
const DESKTOP = '(min-width: 991px)'

/** Adjacent copies let source's track slide through a wrap before an invisible reset. */
function Carousel<T>({
  items,
  getKey,
  renderSlide,
  labelledBy,
  labels,
  className,
  slideClassName,
  autoplayDelay = 0
}: CarouselProps<T>) {
  const total = items.length
  // Server markup is the desktop one, as before; a narrower screen swaps in Figma's pill once hydrated.
  const desktop = useMediaQuery(DESKTOP, true)
  const [position, setPosition] = useState(total)
  const [animated, setAnimated] = useState(false)
  const [dragOffset, setDragOffset] = useState(0)
  const [reduced, setReduced] = useState(true)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [visible, setVisible] = useState(true)
  const [inView, setInView] = useState(false)
  const [interaction, setInteraction] = useState(0)
  const current = total ? ((position % total) + total) % total : 0
  const paused = hovered || focused || dragging || !visible || !inView
  const root = useRef<HTMLDivElement | null>(null)
  const activeSlide = useRef<HTMLDivElement | null>(null)
  const keepFocus = useRef<'slide' | 'control' | false>(false)
  const drag = useRef<{ x: number; y: number } | null>(null)
  const dragged = useRef(false)
  const clickReset = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  // Crossing 991px swaps the hover arrows and plain dots for the pill. The control that held the keyboard focus
  // is noted while the old one is still mounted, and its counterpart takes the focus once the new one is.
  const pager = useRef<HTMLDivElement | null>(null)
  const laidOutDesktop = useRef(desktop)
  const handOver = useRef<'previous' | 'next' | 'dot' | null>(null)
  if (laidOutDesktop.current !== desktop) {
    laidOutDesktop.current = desktop
    const focused = typeof document === 'undefined' ? null : document.activeElement
    const label = focused?.getAttribute('aria-label')
    handOver.current =
      !focused ||
      !root.current?.contains(focused) ||
      activeSlide.current?.parentElement?.contains(focused)
        ? null
        : label === labels.previous
          ? 'previous'
          : label === labels.next
            ? 'next'
            : 'dot'
  }
  useLayoutEffect(() => {
    const control = handOver.current
    handOver.current = null
    if (!control) return
    const target = [...(root.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
      (button) =>
        control === 'dot'
          ? pager.current?.contains(button) && button.getAttribute('aria-current') === 'true'
          : button.getAttribute('aria-label') === labels[control] &&
            !activeSlide.current?.contains(button)
    )
    target?.focus()
  }, [desktop, labels])

  useEffect(() => {
    const preference = window.matchMedia?.(REDUCED_MOTION)
    const update = () => setReduced(preference?.matches ?? false)
    update()
    preference?.addEventListener('change', update)
    return () => preference?.removeEventListener('change', update)
  }, [])
  useEffect(() => {
    const update = () => setVisible(!document.hidden)
    update()
    document.addEventListener('visibilitychange', update)
    return () => document.removeEventListener('visibilitychange', update)
  }, [])
  useEffect(() => {
    // Autoplay runs while a part of the carousel is on screen: decentraland.org starts the carousels of its
    // lower sections at their first intersection with the viewport.
    const element = root.current
    if (!element || typeof IntersectionObserver === 'undefined') {
      setInView(true)
      return
    }
    const observer = new IntersectionObserver(([entry]) =>
      setInView(entry?.isIntersecting ?? false)
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  useEffect(() => () => clearTimeout(clickReset.current), [])
  useEffect(() => {
    setAnimated(false)
    setPosition(total)
  }, [total])

  const move = useCallback(
    (offset: number, manual = true) => {
      if (!total) return
      if (manual) setInteraction((value) => value + 1)
      setAnimated(!reduced)
      setPosition((previous) => {
        const next = previous + offset
        if (reduced) return total + (((next % total) + total) % total)
        // Fast repeated input may exhaust the clone range before a transition settles.
        return next < 0 || next >= total * 3 ? total + (((next % total) + total) % total) : next
      })
    },
    [total, reduced]
  )
  const go = (index: number) => {
    setInteraction((value) => value + 1)
    setAnimated(!reduced)
    setPosition(total + index)
  }
  const rememberFocus = () => {
    const slide = activeSlide.current
    keepFocus.current = slide?.contains(document.activeElement)
      ? slide === document.activeElement
        ? 'slide'
        : 'control'
      : false
  }
  const settle = useCallback(() => {
    if (!total || (position >= total && position < total * 2)) return
    const slide = activeSlide.current
    keepFocus.current = slide?.contains(document.activeElement)
      ? slide === document.activeElement
        ? 'slide'
        : 'control'
      : false
    setAnimated(false)
    setPosition(total + current)
  }, [position, total, current])
  useEffect(() => {
    if (!animated) return
    // Also settles when transitionend is absent after a resize, interruption or hidden tab.
    const timeout = setTimeout(settle, reduced ? 0 : TRANSITION_MS)
    return () => clearTimeout(timeout)
  }, [animated, settle, reduced])
  useEffect(() => {
    if (!Number.isFinite(autoplayDelay) || autoplayDelay <= 0 || total < 2 || reduced || paused)
      return
    const interval = setInterval(() => move(1, false), autoplayDelay)
    return () => clearInterval(interval)
  }, [autoplayDelay, total, reduced, paused, move, interaction])
  useEffect(() => {
    const slide = activeSlide.current
    const target = keepFocus.current
    keepFocus.current = false
    if (!target || !slide || slide.contains(document.activeElement)) return
    const control =
      target === 'control'
        ? slide.querySelector<HTMLElement>(
            'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        : null
    ;(control ?? slide).focus()
  }, [current, position])

  const cancelDrag = () => {
    drag.current = null
    dragged.current = false
    setDragging(false)
    setDragOffset(0)
  }
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (
      event.button !== 0 ||
      (event.target instanceof Element &&
        event.target.closest(
          'button, input, select, textarea, [role="button"], [contenteditable="true"]'
        ))
    )
      return
    drag.current = { x: event.clientX, y: event.clientY }
    dragged.current = false
    if (animated) settle()
    setAnimated(false)
    setDragging(true)
  }
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current
    if (!start) return
    if (event.pointerType === 'mouse' && event.buttons === 0) {
      cancelDrag()
      return
    }
    const dx = event.clientX - start.x
    if (Math.abs(dx) <= Math.abs(event.clientY - start.y)) return
    setDragOffset(dx)
    if (Math.abs(dx) > 5) dragged.current = true
    if (
      event.pointerType === 'mouse' &&
      Math.abs(dx) >= SWIPE_THRESHOLD_PX &&
      !event.currentTarget.hasPointerCapture?.(event.pointerId)
    )
      event.currentTarget.setPointerCapture?.(event.pointerId)
  }
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current
    drag.current = null
    setDragging(false)
    setDragOffset(0)
    if (!start) return
    const dx = event.clientX - start.x
    const horizontal = Math.abs(dx) > Math.abs(event.clientY - start.y)
    if (horizontal && Math.abs(dx) >= SWIPE_THRESHOLD_PX) {
      dragged.current = true
      move(dx < 0 ? 1 : -1)
    }
    clearTimeout(clickReset.current)
    clickReset.current = setTimeout(() => (dragged.current = false), 0)
  }
  const onClickCapture = (event: MouseEvent<HTMLDivElement>) => {
    if (!dragged.current) return
    dragged.current = false
    event.preventDefault()
    event.stopPropagation()
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    rememberFocus()
    move(event.key === 'ArrowLeft' ? -1 : 1)
    event.preventDefault()
  }
  if (!total) return null
  return (
    <div
      ref={root}
      className={[styles.carousel, className].filter(Boolean).join(' ')}
      role="group"
      aria-roledescription="carousel"
      aria-labelledby={labelledBy}
      data-dragging={dragging}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={cancelDrag}
      onLostPointerCapture={() => {
        if (drag.current) cancelDrag()
      }}
      onDragStart={(event) => event.preventDefault()}
      onClickCapture={onClickCapture}
      onKeyDown={onKeyDown}
      onPointerEnter={(event) => {
        if (event.pointerType !== 'touch') setHovered(true)
      }}
      onPointerLeave={(event) => {
        setHovered(false)
        if (!event.currentTarget.hasPointerCapture?.(event.pointerId)) cancelDrag()
      }}
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false)
      }}
    >
      <div
        className={styles.track}
        data-animated={animated && !reduced}
        style={
          { '--carousel-position': position, '--carousel-drag': `${dragOffset}px` } as CSSProperties
        }
        onTransitionEnd={(event) => {
          if (event.target === event.currentTarget) settle()
        }}
      >
        {[...items, ...items, ...items].map((item, index) => {
          const active = index === position
          return (
            <div
              key={`${getKey(item)}-${index}`}
              ref={active ? activeSlide : undefined}
              tabIndex={active ? -1 : undefined}
              className={[
                styles.slide,
                active ? styles.active : index < position ? styles.peekStart : styles.peekEnd,
                slideClassName
              ]
                .filter(Boolean)
                .join(' ')}
              role={active ? 'group' : undefined}
              aria-roledescription={active ? 'slide' : undefined}
              aria-label={active ? labels.position(current + 1, total) : undefined}
              aria-live={
                active ? (autoplayDelay && !paused && !reduced ? 'off' : 'polite') : undefined
              }
              aria-hidden={!active || undefined}
              inert={!active || undefined}
            >
              {renderSlide(item, !active)}
            </div>
          )
        })}
      </div>
      {total > 1 && desktop ? (
        <>
          <div className={`${styles.arrow} ${styles.arrowStart}`}>
            <Button
              size="lg"
              variant="quaternary"
              aria-label={labels.previous}
              onClick={() => move(-1)}
            >
              <GeneralLeftArrow size={24} aria-hidden="true" />
            </Button>
          </div>
          <div className={`${styles.arrow} ${styles.arrowEnd}`}>
            <Button size="lg" variant="quaternary" aria-label={labels.next} onClick={() => move(1)}>
              <GeneralRightArrow size={24} aria-hidden="true" />
            </Button>
          </div>
          <div ref={pager} className={styles.dots}>
            <PaginationDots
              appearance="plain"
              count={total}
              current={current}
              onSelect={go}
              pageLabel={labels.goTo}
            />
          </div>
        </>
      ) : null}
      {/* Below 991px, where the hover arrows never show, Figma's pagination-carrousel pill pages the slides. Its
          arrows stay on: the carousel wraps around. */}
      {total > 1 && !desktop ? (
        <div ref={pager} className={`${styles.dots} ${styles.controls}`}>
          <CarrouselControls
            count={total}
            current={current}
            onSelect={go}
            pageLabel={labels.goTo}
            previousLabel={labels.previous}
            nextLabel={labels.next}
            onPrevious={() => move(-1)}
            onNext={() => move(1)}
          />
        </div>
      ) : null}
    </div>
  )
}
export { Carousel }
export type { CarouselLabels, CarouselProps }
