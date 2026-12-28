import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode
} from 'react'
import { pressedWith } from '../../../components/ContextMenu/pressedWith'
import { NavArrow } from '../../../components/NavArrow/NavArrow'
import { PaginationDots } from '../../../components/PaginationDots/PaginationDots'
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
  const multiple = total > 1
  const [trackPosition, setPosition] = useState(total)
  const position = multiple ? trackPosition : 0
  const [animated, setAnimated] = useState(false)
  const [dragOffset, setDragOffset] = useState(0)
  const [reduced, setReduced] = useState(true)
  const [hovered, setHovered] = useState(false)
  const [focusPauses, setFocusPauses] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [visible, setVisible] = useState(true)
  const [inView, setInView] = useState(false)
  const [interaction, setInteraction] = useState(0)
  const current = total ? ((position % total) + total) % total : 0
  const paused = hovered || focusPauses || dragging || !visible || !inView
  const root = useRef<HTMLDivElement | null>(null)
  const activeSlide = useRef<HTMLDivElement | null>(null)
  const keepFocus = useRef<'slide' | 'control' | false>(false)
  const pressedArrow = useRef<{ arrow: HTMLButtonElement; id: number } | null>(null)
  const drag = useRef<{ x: number; y: number } | null>(null)
  const dragged = useRef(false)
  const clickReset = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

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
  const cancelDrag = useCallback(() => {
    drag.current = null
    dragged.current = false
    setDragging(false)
    setDragOffset(0)
  }, [])
  useEffect(() => () => clearTimeout(clickReset.current), [])
  useEffect(() => {
    setAnimated(false)
    setPosition(total)
    cancelDrag()
  }, [total, cancelDrag])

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

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!multiple || event.button !== 0) return
    const control =
      event.target instanceof Element &&
      event.target.closest(
        'button, input, select, textarea, [role="button"], [contenteditable="true"]'
      )
    if (control && !control.hasAttribute('data-carousel-swipe')) return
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
  useEffect(() => {
    // A release outside the button never reaches its click handler.
    const finish = (event: globalThis.PointerEvent) => {
      const press = pressedArrow.current
      if (!press || event.pointerId !== press.id) return
      if (event.type === 'pointerup' && event.composedPath().includes(press.arrow)) return
      pressedArrow.current = null
      if (document.activeElement === press.arrow) setFocusPauses(false)
    }
    document.addEventListener('pointerup', finish, true)
    document.addEventListener('pointercancel', finish, true)
    return () => {
      document.removeEventListener('pointerup', finish, true)
      document.removeEventListener('pointercancel', finish, true)
    }
  }, [])

  const arrowInput = {
    onPointerDown(event: PointerEvent<HTMLButtonElement>) {
      if (event.button === 0)
        pressedArrow.current = { arrow: event.currentTarget, id: event.pointerId }
    },
    onKeyDown() {
      pressedArrow.current = null
      setFocusPauses(true)
    }
  }
  const onArrowClick = (event: MouseEvent<HTMLButtonElement>, offset: number) => {
    const arrow = event.currentTarget
    const source = pressedWith(event, pressedArrow.current?.arrow === arrow)
    pressedArrow.current = null
    // A click can change the input method without changing which arrow has focus.
    if (source === 'keyboard') {
      // The outgoing slide becomes inert. Keep focus on a control that can resume rotation on blur.
      const focused = document.activeElement
      if (!root.current?.contains(focused) || activeSlide.current?.contains(focused)) {
        arrow.focus({ preventScroll: true })
      }
      setFocusPauses(true)
    } else if (document.activeElement === arrow) setFocusPauses(false)
    move(offset)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!multiple || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
    rememberFocus()
    move(event.key === 'ArrowLeft' ? -1 : 1)
    event.preventDefault()
  }
  if (!total) return null
  const slides = multiple ? [...items, ...items, ...items] : items
  return (
    <div
      ref={root}
      className={[styles.carousel, className].filter(Boolean).join(' ')}
      role="group"
      aria-roledescription="carousel"
      aria-labelledby={labelledBy}
      data-dragging={multiple ? dragging : undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={cancelDrag}
      onLostPointerCapture={(event) => {
        // Losing capture while the primary mouse button is down can precede another move or up.
        if (event.pointerType === 'mouse' && (event.buttons & 1) !== 0) return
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
      onFocusCapture={() => setFocusPauses(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusPauses(false)
      }}
    >
      {/* The slides fade out where the screen or the section cuts them; the arrows stay outside the fade. */}
      <div className={styles.stage}>
        <div className={styles.viewport}>
          <div
            className={styles.track}
            data-animated={animated && !reduced}
            style={
              {
                '--carousel-position': position,
                '--carousel-drag': `${dragOffset}px`
              } as CSSProperties
            }
            onTransitionEnd={(event) => {
              if (event.target === event.currentTarget) settle()
            }}
          >
            {slides.map((item, index) => {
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
        </div>
        {multiple && (
          <>
            <NavArrow
              {...arrowInput}
              className={styles.previous}
              direction="left"
              aria-label={labels.previous}
              onClick={(event) => onArrowClick(event, -1)}
            />
            <NavArrow
              {...arrowInput}
              className={styles.next}
              direction="right"
              aria-label={labels.next}
              onClick={(event) => onArrowClick(event, 1)}
            />
          </>
        )}
      </div>
      {multiple && (
        <div className={styles.dots}>
          <PaginationDots
            count={total}
            current={current}
            onSelect={go}
            pageLabel={labels.goTo}
            spacing="minimum-target"
          />
        </div>
      )}
    </div>
  )
}
export { Carousel }
export type { CarouselLabels, CarouselProps }
