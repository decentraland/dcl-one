
import { useEffect, useState, useSyncExternalStore } from 'react'
import { fetchMapGridAge, mapGridAgeLabel, MAP_GRID_AGE_POLL_MS, type MapGridAge } from '@explorer-core/features/map/gridAge'

function subscribeVisibility(onChange: () => void): () => void {
  document.addEventListener('visibilitychange', onChange)
  return () => document.removeEventListener('visibilitychange', onChange)
}

const pageVisible = (): boolean => document.visibilityState !== 'hidden'

export function useMapGridAge(base: string, shown: boolean): string | null {
  const visible = useSyncExternalStore(subscribeVisibility, pageVisible, () => true)
  const active = shown && visible
  const [age, setAge] = useState<MapGridAge | null>(null)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    let pending: AbortController | null = null
    const read = (): void => {
      pending?.abort()
      const controller = new AbortController()
      pending = controller
      setNow(Date.now())
      fetchMapGridAge(base, controller.signal).then(
        (answer) => {
          if (controller.signal.aborted) return
          setAge(answer)
          setNow(Date.now())
        },
        () => {
          if (!controller.signal.aborted) setNow(Date.now())
        }
      )
    }
    read()
    const timer = setInterval(read, MAP_GRID_AGE_POLL_MS)
    return () => {
      pending?.abort()
      clearInterval(timer)
      setAge(null)
    }
  }, [base, active])
  return active && age != null ? mapGridAgeLabel(age.checkedAt, now + age.skew) : null
}
