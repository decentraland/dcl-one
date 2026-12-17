// Reads the next page when a list's end comes into view: the browse grid, the announcements, the gift picker and Places.
import { useEffect, useRef, type RefObject } from 'react'
import styles from './LoadMore.module.css'

// The observer is made again whenever the list grows, so a page that leaves the end still in view
// reads the next one too. jsdom has no IntersectionObserver: the list then shows its first page only.
// `root` is the list's own scroller when it is not the page's; `rootMargin` how far ahead of the end it reads.
export function LoadMore({ count, onVisible, root, rootMargin = '0px 0px 200px 0px' }: { count: number; onVisible: () => void; root?: RefObject<HTMLElement | null>; rootMargin?: string }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const visible = useRef(onVisible)
  visible.current = onVisible
  useEffect(() => {
    const el = ref.current
    if (el == null || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) visible.current()
    }, { root: root?.current ?? null, rootMargin })
    io.observe(el)
    return () => io.disconnect()
  }, [count, root, rootMargin])
  return <div ref={ref} className={styles.loadMore} aria-hidden="true" />
}
