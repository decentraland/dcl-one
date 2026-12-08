
import { useLayoutEffect } from 'react'
import { subscribeHudScale } from '@explorer-core/lib/hudScale'

export interface InteractableArea {
  left: number
  top: number
  right: number
  bottom: number
}

const elements = new Set<Element>()
let reporter: ((area: InteractableArea) => void) | null = null
let reported: number | null = null
let queued = false
let observer: ResizeObserver | null = null

function measure(): void {
  queued = false
  if (reporter == null) return
  let left = 0
  for (const el of elements) {
    const r = el.getBoundingClientRect()
    if (r.width > 0 && r.height > 0) left = Math.max(left, r.right)
  }
  left = Math.round(left)
  if (left === reported) return
  reported = left
  reporter({ left, top: 0, right: 0, bottom: 0 })
}

function schedule(): void {
  if (queued) return
  queued = true
  queueMicrotask(measure)
}

export function hudInsetRef(el: Element | null): (() => void) | undefined {
  if (el == null) return
  observer ??= new ResizeObserver(schedule)
  observer.observe(el)
  el.addEventListener('transitionend', schedule)
  elements.add(el)
  schedule()
  return () => {
    observer?.unobserve(el)
    el.removeEventListener('transitionend', schedule)
    elements.delete(el)
    schedule()
  }
}

export function useHudInsetReport(report: (area: InteractableArea) => void, enabled: boolean): void {
  useLayoutEffect(() => {
    if (!enabled) return
    reporter = report
    schedule()
    const unsubscribe = subscribeHudScale(schedule)
    return () => {
      reporter = null
      reported = null
      unsubscribe()
    }
  }, [report, enabled])
}
