// The purchase dialog's avatar window (the Preview layout's left side): the buyer's own avatar wearing the item, or
// playing the emote, drawn by the engine in the app under this page (@dcl/one-ui/apps/shop/purchasePreview). The window
// tells the app where it is, shows a spinner until the app says the avatar is drawn, then is cut out of this page's
// dialog (its scrim and its card), so the engine's picture shows through. The dialog's overlay is not cut: a press in
// the window still lands on the dialog, never on the page under it. An emote's STOP / PLAY stays drawn here, kept out
// of the cut. An avatar that can't be drawn leaves the window empty.

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Spinner } from '@dcl/one-ui'
import { holeClip } from '@explorer-core/lib/holeClip'
import { subscribeHudScale } from '@explorer-core/lib/hudScale'
import { SHOP_PREVIEW_EVENT, SHOP_PREVIEW_PROTOCOL, type ShopPreviewEvent, type ShopPreviewRect, type ShopPreviewState } from '@dcl/one-ui/apps/shop/purchasePreview'
import styles from './purchaseAvatar.module.css'

/** The page's line to the app: its event out, the app's answers in. */
export interface ShopPreviewLink {
  post(event: ShopPreviewEvent): void
  /** Hears the app's answers; returns the unsubscribe. */
  listen(listener: (state: ShopPreviewState) => void): () => void
}

/** The window's corners, in the design's pixels (the panel's avatar box, radius/md). */
const RADIUS = 12

let nextId = 1

type Measured = ShopPreviewRect & { scale: number }
const sameRect = (a: Measured | null, b: Measured): boolean =>
  a != null && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height && a.scale === b.scale

/**
 * The cut, in the dialog's layers' own pixels (they fill the page from its top left, unscaled): the window, rounded,
 * open; the button's box (when there is one) closed again inside it, so the button is still drawn and pressed here.
 */
export function windowCut(rect: ShopPreviewRect, radius: number, button?: { left: number; top: number; right: number; bottom: number }): string {
  const hole = holeClip(rect, { topLeft: radius, topRight: radius, bottomRight: radius, bottomLeft: radius }).clipPath as string
  if (button == null) return hole
  const { left, top, right, bottom } = button
  const box = [`${left}px ${top}px`, `${right}px ${top}px`, `${right}px ${bottom}px`, `${left}px ${bottom}px`, `${left}px ${top}px`]
  // evenodd: a box inside the hole is inside the shape again. The path goes back to 0 0 between the two.
  return hole.replace(/, 0 0\)$/, `, 0 0, ${box.join(', ')}, 0 0)`)
}

export function PurchaseAvatar({ link, urn, category }: { link: ShopPreviewLink; urn: string; category?: string }): React.JSX.Element {
  const emote = category === 'emote'
  const [id] = useState(() => nextId++)
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [playing, setPlaying] = useState(true)
  const [rect, setRect] = useState<Measured | null>(null)
  const self = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)

  useEffect(() => link.listen((answer) => answer.id === id && setState(answer.state)), [link, id])

  // Where the window is on screen. It moves when the page is resized, the HUD's scale changes (a transform, which no
  // ResizeObserver sees), the dialog scrolls, or what is above it in the dialog changes height (so does every box
  // holding it: they are watched up to the dialog).
  useLayoutEffect(() => {
    const el = self.current
    if (el == null) return
    const measure = (): void => {
      const box = el.getBoundingClientRect()
      if (!(box.width > 0 && box.height > 0)) return
      const next = { x: box.left, y: box.top, width: box.width, height: box.height, scale: el.offsetWidth > 0 ? box.width / el.offsetWidth : 1 }
      setRect((prev) => (sameRect(prev, next) ? prev : next))
    }
    measure()
    const observer = new ResizeObserver(measure)
    for (let box: HTMLElement | null = el; box != null && !box.hasAttribute('data-shell-dialog'); box = box.parentElement) observer.observe(box)
    window.addEventListener('resize', measure)
    window.addEventListener('scroll', measure, { capture: true, passive: true })
    const unsubscribe = subscribeHudScale(measure)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', measure)
      window.removeEventListener('scroll', measure, { capture: true })
      unsubscribe()
    }
  }, [])

  useEffect(() => {
    if (rect == null) return
    const { x, y, width, height, scale } = rect
    link.post({
      type: SHOP_PREVIEW_EVENT,
      v: SHOP_PREVIEW_PROTOCOL,
      open: { id, urn, emote, category: emote ? null : (category ?? null), rect: { x, y, width, height }, dpr: window.devicePixelRatio || 1, radius: RADIUS * scale, playing }
    })
  }, [link, id, urn, emote, category, rect, playing])
  useEffect(() => () => link.post({ type: SHOP_PREVIEW_EVENT, v: SHOP_PREVIEW_PROTOCOL, open: null }), [link])

  // Open once the avatar is drawn, never before: until then the app's page, not the avatar, is under the window.
  useLayoutEffect(() => {
    const layers = self.current?.closest<HTMLElement>('[data-shell-dialog-layers]')
    if (state !== 'ready' || rect == null || layers == null) return
    layers.style.clipPath = windowCut(rect, RADIUS * rect.scale, button.current?.getBoundingClientRect())
    return () => {
      layers.style.clipPath = ''
    }
  }, [state, rect, playing])

  return (
    <div ref={self} className={styles.window}>
      {state === 'loading' && (
        <span className={styles.loading} role="status" aria-label="Loading your avatar">
          <Spinner variant="thin" size={48} />
        </span>
      )}
      {state === 'ready' && emote && (
        <button ref={button} type="button" className={styles.play} aria-pressed={playing} onClick={() => setPlaying((on) => !on)}>
          {playing ? 'Stop' : 'Play'}
        </button>
      )}
    </div>
  )
}
