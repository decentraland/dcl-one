import { useEffect, useRef, type ComponentPropsWithoutRef } from 'react'
import styles from './SectionSubnav.module.css'

/** The violet field as a class, for an element that paints it itself. */
export const sectionField = styles.field

export type SectionSubnavProps = ComponentPropsWithoutRef<'div'> & {
  /** Paints the section's violet field behind the whole page. */
  pageField?: boolean
  /** The translucent wash that deepens once the page scrolls. */
  washed?: boolean
}

/** A section's sub nav under Sites' top bar, as the Shop and Create draw it; `data-section-subnav` lets the top bar match it. */
export default function SectionSubnav({ pageField = true, washed = true, className, ...props }: SectionSubnavProps) {
  const ref = useRef<HTMLDivElement>(null)
  useScrolledMark(ref)
  const classes = [pageField && styles.page, washed && styles.wash, className].filter(Boolean).join(' ')
  return <div ref={ref} className={classes || undefined} data-section-subnav="" {...props} />
}

const SCROLL_ENTER = 24
const SCROLL_EXIT = 4

// Hysteresis keeps a page resting near the threshold from flickering. The scroll event sets the marks itself, so the
// bars change in that frame, not after a render. The body mark is shared: it stays while any mounted instance is
// scrolled, so one unmounting during a route change doesn't clear it under the other.
let scrolledCount = 0

export function useScrolledMark(target: { current: HTMLElement | null }, enabled = true): void {
  useEffect(() => {
    if (!enabled) return
    let on = false
    const apply = (next: boolean) => {
      on = next
      target.current?.toggleAttribute('data-scrolled', next)
      scrolledCount += next ? 1 : -1
      document.body.toggleAttribute('data-page-scrolled', scrolledCount > 0)
    }
    const onScroll = () => {
      const next = on ? window.scrollY > SCROLL_EXIT : window.scrollY > SCROLL_ENTER
      if (next !== on) apply(next)
    }
    if (window.scrollY > SCROLL_ENTER) apply(true)
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      window.removeEventListener('scroll', onScroll)
      if (on) apply(false)
    }
  }, [target, enabled])
}
