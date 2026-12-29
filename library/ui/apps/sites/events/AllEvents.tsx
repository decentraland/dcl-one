import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type Ref
} from 'react'
import { GeneralLeftArrow, GeneralRightArrow } from '../../../foundations/icons'
import { Tabs } from '../../../components/Tabs/Tabs'
import { TabsBar } from '../../../components/TabsBar/TabsBar'
import { Button } from '../../../components/Button/Button'
import { ScrollThumb } from '../../../components/ScrollThumb/ScrollThumb'
import { useArrowFocusHandoff } from '../../../hooks/useArrowFocusHandoff'
import { pressedWith } from '../../../components/ContextMenu/pressedWith'
import { swipeStep } from '../shared/swipe'
import { Busy } from './Busy'
import { DayCard, UpcomingCard } from './cards'
import { MyEvents, type MyEventsProps } from './MyEvents'
import type { ExperienceCardProps } from './types'
import { useEventsCopy } from './locale'
import { Notice } from './Notice'
import styles from './AllEvents.module.css'

type AllEventsDay = {
  /** Stable per day, e.g. its ISO date. */
  key: string
  /** "Today", "Tomorrow", "Fri, Nov 13". */
  label: string
  /** The full date for assistive technology. */
  fullLabel: string
  isToday: boolean
  cards: readonly ExperienceCardProps[]
}

type AllEventsTab = 'all' | 'my'

/** Which way the last gesture or arrow paged, so the new days slide in from that side. */
type PageDirection = 'previous' | 'next'

type AllEventsProps = {
  sectionRef?: Ref<HTMLElement>
  /** The section's id, so the page can scroll to it. */
  id?: string
  days: readonly AllEventsDay[]
  /** Adjacent days from the same calendar read. Only the dragged side mounts. */
  previousDay?: AllEventsDay
  nextDay?: AllEventsDay
  /** One column per day from tablet up; one list on phones, as source. */
  layout: 'columns' | 'list' | 'responsive'
  canGoBack: boolean
  /** False at the last day the page offers. */
  canGoForward?: boolean
  onPrevious: () => void
  onNext: () => void
  /** All Events and My Events, for signed-in members only, as source; omitted, the section shows its title. */
  views?: {
    active: AllEventsTab
    hrefs: Record<AllEventsTab, string>
    /** Runs before a link is followed, so the page can navigate in place. */
    onFollow?: (view: AllEventsTab, event: MouseEvent<HTMLAnchorElement>) => void
  }
  /** What My Events shows while it is the active view. */
  mine?: MyEventsProps
  status?: 'ready' | 'loading' | 'unavailable'
  onRetry?: () => void
  /** Filters beside the title or the views, such as the date range the host owns. */
  controls?: ReactNode
}

const VIEWS = [
  { id: 'all', label: 'All Events' },
  { id: 'my', label: 'My Events' }
] as const

/**
 * All Events and My Events, source's pill tabs. Each is a link to its URL (so it works without script
 * and can be shared); the page swaps the panel in place.
 */
function Views({
  active,
  hrefs,
  onFollow,
  panelId
}: NonNullable<AllEventsProps['views']> & { panelId: string }) {
  const { text } = useEventsCopy()
  return (
    <TabsBar label={text('Events views')} variant="pill" className={styles.tabs}>
      {VIEWS.map((view) => (
        <Tabs
          key={view.id}
          variant="pill"
          label={text(view.label)}
          href={hrefs[view.id]}
          selected={view.id === active}
          aria-controls={panelId}
          onClick={onFollow && ((event: MouseEvent<HTMLAnchorElement>) => onFollow(view.id, event))}
        />
      ))}
    </TabsBar>
  )
}

function DayColumn({ day }: { day: AllEventsDay }) {
  const { text } = useEventsCopy()
  const scroller = useRef<HTMLUListElement>(null)
  return (
    <div className={styles.dayColumn}>
      <ul
        ref={scroller}
        className={styles.column}
        aria-label={text('Events for {day}', { day: day.fullLabel })}
        tabIndex={0}
      >
        {day.cards.length ? (
          day.cards.map((card) => (
            <li key={card.id}>
              <DayCard {...card} />
            </li>
          ))
        ) : (
          <li className={styles.empty}>{text('No events this day.')}</li>
        )}
        <li className={styles.filler} aria-hidden="true" />
      </ul>
      <ScrollThumb target={scroller} tone="web" className={styles.columnThumb} />
    </div>
  )
}

function DayList({ days }: { days: readonly AllEventsDay[] }) {
  const { text } = useEventsCopy()
  const cards = days.flatMap((day) => day.cards)
  if (!cards.length) return <p className={styles.message}>{text('No events this day.')}</p>
  return (
    <ul
      className={styles.list}
      aria-label={days[0] && text('Events for {day}', { day: days[0].fullLabel })}
    >
      {cards.map((card) => (
        <li key={card.id}>
          <UpcomingCard {...card} coverPosition="start" reminderSurface />
        </li>
      ))}
    </ul>
  )
}

const SLIDE_MS = 400
const TAP_SLOP_PX = 6

type Slide = {
  from: AllEventsDay
  step: 1 | -1
} & (
  | { phase: 'drag' }
  | { phase: 'return'; dx: number }
  | { phase: 'waiting'; dx: number; preview?: AllEventsDay }
  | { phase: 'page'; dx: number; destination: string; preview?: AllEventsDay }
)

function zoomed() {
  return (window.visualViewport?.scale ?? 1) > 1
}

/** Every event, day by day, with previous and next days. */
function AllEvents({
  days,
  previousDay,
  nextDay,
  layout,
  canGoBack,
  canGoForward = true,
  onPrevious,
  onNext,
  views,
  mine,
  status = 'ready',
  onRetry,
  id,
  sectionRef,
  controls
}: AllEventsProps) {
  const { text } = useEventsCopy()
  const titleId = useId()
  const panelId = useId()
  const [direction, setDirection] = useState<PageDirection>()
  // An arrow is disabled at its end of the days; if it had the keyboard focus, the focus moves to the other one.
  const previousArrow = useRef<HTMLButtonElement>(null)
  const nextArrow = useRef<HTMLButtonElement>(null)
  // Keyed on the first day alone: a press moves it, while a resize that changes the columns (and so the count of days
  // or which arrow can move) does not, so it neither uses up a press's note nor moves the focus with no press.
  const noteArrowFocus = useArrowFocusHandoff(previousArrow, nextArrow, days[0]?.key)
  const current = days[0]
  const list = layout === 'list' && views?.active !== 'my'
  const track = useRef<HTMLDivElement>(null)
  const [slide, setSlide] = useState<Slide | null>(null)
  const [panning, setPanning] = useState(false)
  const start = useRef<{
    id: number
    x: number
    y: number
    horizontal?: boolean
    dx: number
  } | null>(null)
  useEffect(() => {
    if (!list) return
    const viewport = window.visualViewport
    const update = () => setPanning(zoomed())
    update()
    viewport?.addEventListener('resize', update)
    return () => viewport?.removeEventListener('resize', update)
  }, [list])
  useLayoutEffect(() => {
    // History can change the day while a finger is still on the date bar.
    start.current = null
    if (!list || panning) setSlide(null)
  }, [list, panning, current?.key])

  // The URL owns the active day. Rebase the track when it changes so a second
  // gesture starts on that day, even if the first animation has not finished.
  const paged = slide?.phase === 'page'
  const preview = paged && status !== 'ready' ? slide.preview : undefined
  const neighbour = slide?.step === 1 ? nextDay : previousDay
  const adjacent = paged ? slide.from : slide?.phase === 'waiting' ? slide.preview : neighbour
  const dragging = slide?.phase === 'drag' || slide?.phase === 'waiting'
  useLayoutEffect(() => {
    if (slide?.phase === 'waiting') track.current?.style.setProperty('--day-drag', `${slide.dx}px`)
    else if (slide?.phase !== 'drag') track.current?.style.removeProperty('--day-drag')
    if (!slide) return
    const key = current?.key
    if (slide.phase === 'waiting') {
      if (key !== slide.from.key) {
        setSlide(
          key && (!slide.preview || key === slide.preview.key)
            ? { ...slide, phase: 'page', destination: key }
            : null
        )
        return
      }
      // A cancelled navigation never supplies a destination. Bound the wait to one slide.
      const timer = setTimeout(() => setSlide(null), SLIDE_MS)
      return () => clearTimeout(timer)
    }
    if (key !== (paged ? slide.destination : slide.from.key)) {
      setSlide(null)
      return
    }
    if (slide.phase === 'drag') return
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)')
    const element = track.current
    if (reduce?.matches || !element?.animate) {
      setSlide(null)
      return
    }
    const startX = slide.dx + (paged ? slide.step * element.offsetWidth : 0)
    const animation = element.animate(
      [{ transform: `translateX(${startX}px)` }, { transform: 'translateX(0)' }],
      { duration: SLIDE_MS, easing: 'ease' }
    )
    const settle = () => setSlide(null)
    animation.onfinish = settle
    reduce?.addEventListener?.('change', settle)
    return () => {
      animation.onfinish = null
      animation.cancel()
      reduce?.removeEventListener?.('change', settle)
    }
  }, [slide, paged, current?.key])

  const allowed = (step: number) => (step === 1 ? canGoForward : canGoBack)
  const page = (side: PageDirection, keyboard: boolean, dx = 0) => {
    const step = side === 'next' ? 1 : -1
    if (!allowed(step)) return
    if (list && current && status === 'ready')
      setSlide({
        from: current,
        step,
        dx,
        phase: 'waiting',
        preview: step === 1 ? nextDay : previousDay
      })
    noteArrowFocus(keyboard)
    setDirection(side)
    if (side === 'next') onNext()
    else onPrevious()
  }
  const cancel = () => {
    const dx = start.current?.dx ?? 0
    start.current = null
    setSlide((value) => (value?.phase === 'drag' ? { ...value, phase: 'return', dx } : value))
  }
  const begin = (event: PointerEvent<HTMLDivElement>) => {
    // Card menus render in a portal, but their pointer events still reach this React ancestor.
    if (
      !list ||
      zoomed() ||
      event.pointerType !== 'touch' ||
      !(event.target instanceof Node) ||
      !event.currentTarget.contains(event.target)
    )
      return
    if (!event.isPrimary) return cancel()
    setSlide(null)
    start.current = { id: event.pointerId, x: event.clientX, y: event.clientY, dx: 0 }
  }
  const move = (event: PointerEvent<HTMLDivElement>) => {
    const from = start.current
    if (!from || from.id !== event.pointerId || !current || status !== 'ready') return
    if (zoomed()) return cancel()
    const dx = event.clientX - from.x
    const dy = event.clientY - from.y
    // A native tap can drift a few pixels before the intended gesture starts.
    if (from.horizontal === undefined) {
      const x = Math.abs(dx)
      const y = Math.abs(dy)
      if (Math.max(x, y) <= TAP_SLOP_PX || x === y) return
      from.horizontal = x > y
    }
    if (!from.horizontal) return
    const step = dx < 0 ? 1 : -1
    if (!allowed(step)) {
      from.dx = 0
      if (slide) setSlide(null)
      return
    }
    // React mounts the neighbour only when the side changes. The track follows the finger directly.
    from.dx = dx
    track.current?.style.setProperty('--day-drag', `${dx}px`)
    if (slide?.phase !== 'drag' || slide.step !== step)
      setSlide({ from: current, step, phase: 'drag' })
  }
  const finish = (event: PointerEvent<HTMLDivElement>) => {
    const from = start.current
    if (!from || from.id !== event.pointerId || zoomed() || from.horizontal === false)
      return cancel()
    const dx = event.clientX - from.x
    const step = swipeStep(dx, from.horizontal ? 0 : event.clientY - from.y)
    if (!step || !allowed(step)) return cancel()
    start.current = null
    page(step === 1 ? 'next' : 'previous', false, dx)
  }
  const content =
    status === 'unavailable' ? (
      <div className={styles.message}>
        <Notice tone="error">
          {text('Events are temporarily unavailable.')}{' '}
          {onRetry ? (
            <Button variant="tertiary" size="md" onClick={onRetry}>
              {text('Retry')}
            </Button>
          ) : null}
        </Notice>
      </div>
    ) : status === 'loading' ? (
      <Busy layout="page">{text('Loading events…')}</Busy>
    ) : (
      <>
        {layout === 'list' && <DayList days={days} />}
        {layout === 'responsive' && (
          <div className={styles.narrowList}>
            <DayList days={days.slice(0, 1)} />
          </div>
        )}
        {layout !== 'list' && (
          <div
            className={styles.columns}
            data-direction={direction}
            style={{ '--columns': days.length } as CSSProperties}
          >
            {days.map((day) => (
              <DayColumn key={day.key} day={day} />
            ))}
          </div>
        )}
      </>
    )
  const panel = views ? { role: 'tabpanel', id: panelId } : {}
  return (
    <section
      id={id}
      ref={sectionRef}
      className={styles.root}
      data-layout={layout}
      aria-labelledby={views ? undefined : titleId}
      aria-label={views ? text('All Events') : undefined}
    >
      <div className={styles.header}>
        {views ? (
          <Views {...views} panelId={panelId} />
        ) : (
          <h2 id={titleId} className={styles.title}>
            {text('All Events')}
          </h2>
        )}
        {controls ? <div className={styles.controls}>{controls}</div> : null}
      </div>
      {views?.active === 'my' && mine ? (
        <div {...panel} aria-label={text('My Events')}>
          <MyEvents {...mine} />
        </div>
      ) : (
        <div
          {...panel}
          aria-label={views ? text('All Events') : undefined}
          className={styles.panel}
          onPointerDownCapture={begin}
          data-swipe={list && !panning ? '' : undefined}
          onPointerMoveCapture={move}
          onPointerCancelCapture={cancel}
          onPointerUpCapture={finish}
        >
          <nav className={styles.dates} aria-label={text('Event days')}>
            <Button
              variant="text"
              size="sm"
              iconOnly
              aria-label={text('Navigate to previous dates')}
              ref={previousArrow}
              disabled={!canGoBack}
              onClick={(event) => {
                page('previous', pressedWith(event) === 'keyboard')
              }}
            >
              <GeneralLeftArrow className={styles.dateIcon} size={20} aria-hidden="true" />
            </Button>
            <ol className={styles.dateLabels} data-direction={direction}>
              {days.map((day) => (
                <li
                  key={day.key}
                  className={styles.dateLabel}
                  aria-current={day.isToday ? 'date' : undefined}
                >
                  <span aria-hidden="true">{day.label}</span>
                  <span className={styles.visuallyHidden}>{day.fullLabel}</span>
                </li>
              ))}
            </ol>
            <Button
              variant="text"
              size="sm"
              iconOnly
              aria-label={text('Navigate to next dates')}
              ref={nextArrow}
              disabled={!canGoForward}
              onClick={(event) => {
                page('next', pressedWith(event) === 'keyboard')
              }}
            >
              <GeneralRightArrow className={styles.dateIcon} size={20} aria-hidden="true" />
            </Button>
          </nav>
          {list ? (
            <div className={styles.viewport}>
              <div ref={track} className={styles.track} data-dragging={dragging ? '' : undefined}>
                <div
                  key={current?.key}
                  className={styles.slide}
                  inert={preview ? true : undefined}
                  aria-hidden={preview ? true : undefined}
                >
                  {preview ? <DayList days={[preview]} /> : content}
                </div>
                {slide && adjacent && adjacent.key !== current?.key && (
                  <div
                    key={adjacent.key}
                    className={styles.slide}
                    inert
                    aria-hidden="true"
                    style={
                      { '--day-offset': `${(paged ? -1 : 1) * slide.step * 100}%` } as CSSProperties
                    }
                  >
                    <DayList days={[adjacent]} />
                  </div>
                )}
              </div>
            </div>
          ) : (
            content
          )}
        </div>
      )}
    </section>
  )
}

export { AllEvents }
export type { AllEventsDay, AllEventsProps, AllEventsTab }
