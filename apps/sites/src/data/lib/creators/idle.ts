type IdleOptions = {
  timeout?: number
  loadTimeout?: number
}

export function afterLoadIdle(
  callback: () => void,
  { timeout = 4000, loadTimeout = 10_000 }: IdleOptions = {}
): () => void {
  let cancelled = false
  let scheduled = false
  let idleId: number | undefined
  let timerId: ReturnType<typeof setTimeout> | undefined
  let loadTimerId: ReturnType<typeof setTimeout> | undefined

  const schedule = () => {
    if (cancelled || scheduled) return
    scheduled = true
    window.removeEventListener('load', schedule)
    clearTimeout(loadTimerId)
    if (typeof window.requestIdleCallback === 'function') idleId = window.requestIdleCallback(run, { timeout })
    else timerId = setTimeout(run, 1)
  }
  const run = () => {
    if (!cancelled) callback()
  }

  if (document.readyState === 'complete') schedule()
  else {
    window.addEventListener('load', schedule, { once: true })
    loadTimerId = setTimeout(schedule, loadTimeout)
  }

  return () => {
    cancelled = true
    window.removeEventListener('load', schedule)
    clearTimeout(loadTimerId)
    if (idleId !== undefined) window.cancelIdleCallback?.(idleId)
    if (timerId !== undefined) clearTimeout(timerId)
  }
}
