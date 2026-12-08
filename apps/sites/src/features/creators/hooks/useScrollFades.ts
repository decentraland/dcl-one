import { useEffect, type RefObject } from 'react'

export type ScrollAxis = 'x' | 'y'

export function useScrollFades(ref: RefObject<HTMLElement | null>, axis: ScrollAxis = 'x'): void {
  useEffect(() => {
    const element = ref.current
    if (!element) return
    const update = () => {
      const scrolled = axis === 'x' ? element.scrollLeft : element.scrollTop
      const max = axis === 'x' ? element.scrollWidth - element.clientWidth : element.scrollHeight - element.clientHeight
      element.toggleAttribute('data-fade-start', scrolled > 1)
      element.toggleAttribute('data-fade-end', scrolled < max - 1)
    }
    update()
    element.addEventListener('scroll', update, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update)
    observer?.observe(element)
    return () => {
      element.removeEventListener('scroll', update)
      observer?.disconnect()
    }
  }, [ref, axis])
}
