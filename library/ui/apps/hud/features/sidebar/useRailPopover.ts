import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'
import { registerCancelLayer } from '@explorer-core/lib/cancelLayers'
import { hasOpenPopup } from '../../design'

/** The 12 of a navigation button's 42 reference px between its right edge and what opens beside
 *  it, as unity-explorer's sidebar places its menus. */
const GAP = 12 / 42

/** What a navigation button opens beside the bar, kept on screen and closed by an outside press or Cancel. Put `ref` and `style` on the panel (position: fixed).
 *
 *  `rise` is the panel's offset above the button (Me, Discover, System); 'bottom' aligns its bottom with the button (Audio, Camera); none centres it (permissions, portable experiences, nearby voice).
 *
 *  `closer` names a control whose own press closes the panel (the Map button), so that press is not an outside press. */
export function useRailPopover(anchor: HTMLElement | null, onClose: () => void, rise?: number | 'bottom', closer?: string): { ref: RefObject<HTMLDivElement | null>; style: CSSProperties } {
  const ref = useRef<HTMLDivElement>(null)
  const [top, setTop] = useState<number | null>(null)
  const [left, setLeft] = useState(0)

  useLayoutEffect(() => {
    if (anchor == null || ref.current == null) return
    const r = anchor.getBoundingClientRect()
    const height = ref.current.getBoundingClientRect().height
    if (rise == null) {
      const half = height / 2
      setTop(Math.max(half + 8, Math.min(r.top + r.height / 2, window.innerHeight - half - 8)))
    } else if (rise === 'bottom') {
      setTop(Math.max(8, r.bottom - height))
    } else {
      const wanted = r.top - rise * (r.height / 42)
      setTop(Math.max(8, Math.min(wanted, window.innerHeight - height - 8)))
    }
    setLeft(r.right + r.width * GAP)
  })

  useEffect(() => {
    const onDown = (e: PointerEvent): void => {
      const t = e.target as Node
      if (ref.current?.contains(t) || anchor?.contains(t)) return
      if (closer != null && t instanceof Element && t.closest(closer) != null) return
      if (hasOpenPopup()) return
      onClose()
    }
    document.addEventListener('pointerdown', onDown, true)
    const off = registerCancelLayer(onClose)
    return () => {
      document.removeEventListener('pointerdown', onDown, true)
      off()
    }
  }, [anchor, onClose, closer])

  return { ref, style: { top: top ?? -9999, left } }
}
