// The purchase dialog's avatar window (the Preview layout's left side): the buyer's own avatar wearing the item, or
// playing the emote, drawn by the engine in the app under this page (@dcl/one-ui/apps/shop/purchasePreview). The window
// tells the app where it is, shows a spinner until the app says the avatar is drawn, then is cut out of this page's
// dialog (its scrim and its card), so the engine's picture shows through. The dialog's overlay is not cut: a press in
// the window still lands on the dialog, never on the page under it, and is passed to the app from there: a drag turns
// the avatar and the wheel zooms it toward the pointer, as the Shop's TRY ON does. An emote's STOP / PLAY stays drawn
// here, kept out of the cut. An avatar that can't be drawn leaves the window empty.

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Spinner } from '@dcl/one-ui'
import { PREVIEW_MAX_ZOOM, PREVIEW_MIN_ZOOM } from '@explorer-core/engine/protocol'
import { holeClip } from '@explorer-core/lib/holeClip'
import { subscribeHudScale } from '@explorer-core/lib/hudScale'
import {
  SHOP_PREVIEW_EVENT,
  SHOP_PREVIEW_INPUT,
  SHOP_PREVIEW_PROTOCOL,
  type ShopPreviewEvent,
  type ShopPreviewHand,
  type ShopPreviewInput,
  type ShopPreviewRect,
  type ShopPreviewState
} from '@dcl/one-ui/apps/shop/purchasePreview'
import styles from './purchaseAvatar.module.css'

/** The page's line to the app: its event out, the app's answers in. */
export interface ShopPreviewLink {
  post(event: ShopPreviewEvent | ShopPreviewInput): void
  /** Hears the app's answers; returns the unsubscribe. */
  listen(listener: (state: ShopPreviewState) => void): () => void
}

/** The window's corners, in the design's pixels (the panel's avatar box, radius/md). */
const RADIUS = 12
/** How fast the wheel zooms: the zoom scales by e^(−deltaY × this) a wheel event, as the Shop's TRY ON's does. */
const ZOOM_PER_DELTA = 0.0015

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

  // The buyer's hand on the drawn avatar. A press in the window lands on the dialog's overlay itself (its layers are cut
  // there; STOP is not, and takes its own); from there a drag turns the avatar, and the wheel zooms it.
  const zoom = useRef(1)
  useEffect(() => {
    const root = self.current?.closest<HTMLElement>('[data-shell-dialog]')
    if (state !== 'ready' || rect == null || root == null) return
    const inside = (e: MouseEvent): boolean =>
      e.target === root && e.clientX >= rect.x && e.clientX < rect.x + rect.width && e.clientY >= rect.y && e.clientY < rect.y + rect.height
    const hand = (h: ShopPreviewHand): void => link.post({ type: SHOP_PREVIEW_INPUT, v: SHOP_PREVIEW_PROTOCOL, id, hand: h })
    let drag: { pointer: number; x: number } | null = null
    // Sent at most once a frame: the drag since the last one (in screen pixels: the engine turns the avatar a degree a
    // pixel), and the zoom last asked for.
    const pending = { dx: 0, since: 0, zoom: null as { zoom: number; anchor: number } | null, frame: 0 }
    const flush = (): void => {
      pending.frame = 0
      const now = performance.now()
      if (pending.dx !== 0) hand({ kind: 'drag', dx: pending.dx * (window.devicePixelRatio || 1), seconds: Math.max(1 / 240, (now - pending.since) / 1000) })
      if (pending.zoom != null) hand({ kind: 'zoom', ...pending.zoom })
      pending.dx = 0
      pending.since = now
      pending.zoom = null
    }
    const schedule = (): void => {
      if (pending.frame === 0) pending.frame = requestAnimationFrame(flush)
    }
    const grab = (e: PointerEvent): void => {
      root.style.cursor = drag != null ? 'grabbing' : inside(e) ? 'grab' : ''
    }
    const down = (e: PointerEvent): void => {
      if (e.button !== 0 || drag != null || !inside(e)) return
      // the focus stays where it is, and nothing is selected
      e.preventDefault()
      drag = { pointer: e.pointerId, x: e.clientX }
      pending.since = performance.now()
      // kept while the pointer leaves the window mid-drag, as a turntable is
      root.setPointerCapture?.(e.pointerId)
      grab(e)
    }
    const move = (e: PointerEvent): void => {
      if (drag?.pointer === e.pointerId) {
        pending.dx += e.clientX - drag.x
        drag.x = e.clientX
        schedule()
      }
      grab(e)
    }
    const up = (e: PointerEvent): void => {
      if (drag?.pointer !== e.pointerId) return
      drag = null
      grab(e)
    }
    const wheel = (e: WheelEvent): void => {
      if (!inside(e)) return
      e.preventDefault()
      const next = Math.min(PREVIEW_MAX_ZOOM, Math.max(PREVIEW_MIN_ZOOM, zoom.current * Math.exp(-e.deltaY * ZOOM_PER_DELTA)))
      if (next === zoom.current) return
      zoom.current = next
      pending.zoom = { zoom: next, anchor: (e.clientY - rect.y) / rect.height }
      schedule()
    }
    root.addEventListener('pointerdown', down)
    root.addEventListener('pointermove', move)
    root.addEventListener('pointerup', up)
    root.addEventListener('pointercancel', up)
    root.addEventListener('lostpointercapture', up)
    root.addEventListener('wheel', wheel, { passive: false })
    return () => {
      root.removeEventListener('pointerdown', down)
      root.removeEventListener('pointermove', move)
      root.removeEventListener('pointerup', up)
      root.removeEventListener('pointercancel', up)
      root.removeEventListener('lostpointercapture', up)
      root.removeEventListener('wheel', wheel)
      // what is waiting for its frame goes now: the window moved (this runs again), or the dialog closed
      if (pending.frame !== 0) {
        cancelAnimationFrame(pending.frame)
        flush()
      }
      root.style.cursor = ''
    }
  }, [state, rect, link, id])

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
