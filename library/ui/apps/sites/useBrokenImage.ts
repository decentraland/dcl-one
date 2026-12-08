import { useCallback, useEffect, useRef, useState } from 'react'

/** Whether an image failed to load; also checked on server-rendered pages, where it can fail before React attaches `onError`. */
export function useBrokenImage(src: string | undefined) {
  const [broken, setBroken] = useState(false)
  const ref = useRef<HTMLImageElement>(null)
  useEffect(() => {
    const img = ref.current
    setBroken(Boolean(img && img.complete && img.naturalWidth === 0 && src))
  }, [src])
  const onError = useCallback(() => setBroken(true), [])
  return { broken, ref, onError }
}
