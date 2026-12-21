// AvatarDragSurface — the page's own hold on the engine's preview avatar: a drag layer and optional
// fit button, both positioned by the page. The layer turns the avatar on drag, lets it
// coast after release (avatarTurner), and passes the wheel to the camera.
// The bridge scene's onMouseDragLocked doesn't reach the preview in every host, so the page
// batches drag and wheel motion once a frame and the scene applies it.
//
// The scene handles Backpack scroll and pan. Both pages use onZoom to fit the avatar, and the Shop uses it
// for wheel zoom too. Unmounting gives back the last zoom sent, even with a change waiting for its frame.
// Either way the turn is given back on unmount, coasting stopped, so the next page starts at its own facing
// and framing.

import { useLayoutEffect, useRef } from 'react'
import { Button, Tooltip } from '@dcl/one-ui'
import { releasePointerFocus } from '../../lib/pressedWith'
import fitAvatarIcon from '../../assets/backpack/fit-avatar-view.png'
import { type ScreenRect, PREVIEW_MAX_ZOOM, PREVIEW_MIN_ZOOM, PREVIEW_SCROLL_PER_NOTCH } from '@explorer-core/engine/protocol'
import { createAvatarTurner, type AvatarTurner } from './avatarTurner'
import styles from './AvatarDragSurface.module.css'

/** How fast the wheel zooms: the zoom scales by e^(−deltaY × this) per wheel event. */
const ZOOM_PER_DELTA = 0.0015
/** A notch of the wheel, as the browser reports it: in pixels, and in lines. */
const WHEEL_PX_PER_NOTCH = 100
const WHEEL_LINES_PER_NOTCH = 3
const FIT_LABEL = 'Fit avatar in view'

const nextFrame = (run: () => void): number =>
  typeof requestAnimationFrame === 'function' ? requestAnimationFrame(run) : (setTimeout(run, 16) as unknown as number)
const cancelFrame = (id: number): void => {
  if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id)
  else clearTimeout(id)
}

export type ZoomPreview = (zoom: number, anchor: number, fit?: {
  panel: ScreenRect
  inset: number
  applied: (zoom: number) => void
}) => void

export function AvatarDragSurface({
  onRotate,
  onZoom,
  fitClassName,
  fitAtNormalSize = false,
  lookKey,
  framePreview,
  onScroll,
  onPan,
  className
}: {
  /** Turns the avatar by these degrees about its vertical axis. */
  onRotate: (degrees: number) => void
  /** Zooms the camera to this many times the framing in use, PREVIEW_MIN_ZOOM to PREVIEW_MAX_ZOOM, keeping the height
   *  `anchor` of the camera's view (0 its top, 1 its bottom) where it is (the scene widens a zoomed-out view about the feet). */
  onZoom?: ZoomPreview
  /** Supply the position of the fit button to show it. */
  fitClassName?: string
  /** Use whole-body scale for built-in looks when the engine cannot measure the outfit. */
  fitAtNormalSize?: boolean
  /** The worn items, independent of catalogue refreshes and selection. */
  lookKey?: string
  /** The Backpack normally frames the selected category. Fitting starts from the whole body. */
  framePreview?: (wholeBody: boolean) => void
  /** Receives PREVIEW_SCROLL_PER_NOTCH per notch, positive to zoom in.
   *  Omit to use camera zoom or pass null to disable wheel zoom. */
  onScroll?: ((delta: number) => void) | null
  /** The right button dragged `dy` pixels down, measured as the page lays this layer out (before any scale
   *  the page is drawn at). Without it the right button does nothing here. */
  onPan?: (dy: number) => void
  className?: string
}): React.JSX.Element {
  const handlers = useRef({ onRotate, onZoom, onScroll, onPan, framePreview })
  handlers.current = { onRotate, onZoom, onScroll, onPan, framePreview }
  const self = useRef<HTMLDivElement>(null)
  // The pointer dragging, and where it was when the last move was counted: the left button turns, the right pans.
  const drag = useRef<{ pointer: number; x: number; y: number; pan: boolean } | null>(null)
  // A Shop wheel event can reach the same zoom without a fit request.
  const fitted = useRef(false)
  const fitting = useRef(false)
  // Unmounting resets the last zoom sent, even when a newer wheel event is queued.
  const zoom = useRef(1)
  const sent = useRef(1)
  // The turn, which counts the degrees it sent: given back on unmount.
  const turner = useRef<AvatarTurner | null>(null)
  turner.current ??= createAvatarTurner((degrees) => handlers.current.onRotate(degrees))
  const pending = useRef({ dy: 0, wheel: 0, zoom: null as number | null, anchor: 0.5, frame: 0 })

  const clearCameraInput = (): void => {
    const p = pending.current
    p.zoom = null
    p.wheel = p.dy = 0
  }

  const flush = (): void => {
    const p = pending.current
    p.frame = 0
    if (p.zoom != null) {
      fitting.current = false
      handlers.current.onZoom?.(p.zoom, p.anchor)
      fitted.current = false
      zoom.current = sent.current = p.zoom
      if (p.zoom === 1) handlers.current.framePreview?.(false)
    }
    if (p.wheel !== 0) handlers.current.onScroll?.(p.wheel)
    if (p.dy !== 0) handlers.current.onPan?.(p.dy)
    clearCameraInput()
  }
  const schedule = (): void => {
    if (pending.current.frame === 0) pending.current.frame = nextFrame(flush)
  }

  // Given back in the layout cleanup: before the next page's EngineViewport reports its region (in its layout
  // effect), so the scene turns this page's avatar back, not one the next page already stood up (the lobby's).
  useLayoutEffect(
    () => () => {
      const p = pending.current
      if (p.frame !== 0) cancelFrame(p.frame)
      p.frame = 0
      const turn = turner.current
      turn?.stop()
      const turned = turn?.turned() ?? 0
      if (turned !== 0) handlers.current.onRotate(-turned)
      if (sent.current !== 1 || fitting.current) handlers.current.onZoom?.(1, 0.5)
      fitting.current = false
    },
    []
  )

  const release = (pointer: number): void => {
    if (drag.current?.pointer === pointer) drag.current = null
  }

  // A different outfit or category starts at its normal framing. Drop wheel and pan
  // input queued for the previous look, but preserve the angle the player chose.
  useLayoutEffect(() => {
    clearCameraInput()
    fitted.current = false
    zoom.current = 1
    if (sent.current !== 1 || fitting.current) handlers.current.onZoom?.(1, 0.5)
    fitting.current = false
    sent.current = 1
    framePreview?.(false)
  }, [lookKey, framePreview])

  const fitAvatar = (event: React.MouseEvent<HTMLButtonElement>): void => {
    releasePointerFocus(event)
    clearCameraInput()
    const scale = fitAtNormalSize ? 1 : PREVIEW_MIN_ZOOM
    fitted.current = !fitAtNormalSize
    framePreview?.(true)
    zoom.current = sent.current = scale
    const surface = self.current
    const panel = surface?.getBoundingClientRect()
    if (!surface?.offsetHeight || !panel?.width || !panel.height) {
      onZoom?.(scale, 0.5)
      return
    }
    const unit = panel.height / surface.offsetHeight
    const top = Math.max(0, panel.top)
    const bottom = Math.min(panel.bottom, event.currentTarget.getBoundingClientRect().top, window.innerHeight)
    fitting.current = true
    onZoom?.(scale, 0.5, {
      panel: { x: panel.left, y: top, width: panel.width, height: bottom - top },
      inset: 32 * unit,
      applied: (value) => {
        if (!fitting.current) return
        fitting.current = false
        fitted.current = value < 1
        zoom.current = sent.current = value
      }
    })
  }

  const surface = (
    <div
      ref={self}
      className={`${styles.surface} ${className ?? ''}`.trim()}
      aria-hidden="true"
      data-testid="avatar-drag-surface"
      onPointerDown={(e) => {
        const pan = e.button === 2 && !fitted.current && handlers.current.onPan != null
        if (e.button !== 0 && !pan) return
        if (drag.current != null) return
        drag.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY, pan }
        // Kept while the pointer leaves the avatar mid-drag, as a turntable is.
        e.currentTarget.setPointerCapture?.(e.pointerId)
      }}
      onPointerMove={(e) => {
        const d = drag.current
        if (d == null || d.pointer !== e.pointerId) return
        if (d.pan && fitted.current) return
        if (d.pan) {
          // The page may be drawn at a scale (a transform): the drag is counted in the pixels it is laid out in.
          const drawn = e.currentTarget.getBoundingClientRect().height
          const laid = e.currentTarget.offsetHeight
          pending.current.dy += (e.clientY - d.y) * (drawn > 0 && laid > 0 ? laid / drawn : 1)
          schedule()
        } else turner.current?.drag(e.clientX - d.x)
        d.x = e.clientX
        d.y = e.clientY
      }}
      onPointerUp={(e) => release(e.pointerId)}
      onPointerCancel={(e) => release(e.pointerId)}
      onLostPointerCapture={(e) => release(e.pointerId)}
      onContextMenu={(e) => {
        if (handlers.current.onPan != null) e.preventDefault()
      }}
      onWheel={(e) => {
        if (handlers.current.onScroll != null) {
          const notches = e.deltaMode === 1 ? e.deltaY / WHEEL_LINES_PER_NOTCH : e.deltaY / WHEEL_PX_PER_NOTCH
          if (notches === 0) return
          // Inward scroll returns to the category before the scene takes over.
          if (fitted.current) {
            if (notches < 0) {
              // Coalesce the trackpad events in this frame into one return to the category.
              pending.current.zoom = 1
              pending.current.anchor = 0.5
              schedule()
            }
            return
          }
          // Wheel up (a negative deltaY) zooms in.
          pending.current.wheel -= notches * PREVIEW_SCROLL_PER_NOTCH
          schedule()
          return
        }
        // Backpack tabs without scene scrolling leave the wheel alone.
        if (onZoom == null || onScroll === null) return
        // A measured outfit can be wider than the wheel's ordinary limit.
        const minimum = Math.min(PREVIEW_MIN_ZOOM, zoom.current)
        const next = Math.min(PREVIEW_MAX_ZOOM, Math.max(minimum, zoom.current * Math.exp(-e.deltaY * ZOOM_PER_DELTA)))
        if (next === zoom.current) return
        fitting.current = false
        zoom.current = next
        const box = self.current?.getBoundingClientRect() ?? null
        pending.current.anchor = box != null && box.height > 0 ? Math.min(1, Math.max(0, (e.clientY - box.top) / box.height)) : 0.5
        pending.current.zoom = next
        schedule()
      }}
    />
  )
  return (
    <>
      {surface}
      {onZoom && fitClassName && (
        <Tooltip appearance="hud" side="top" label={FIT_LABEL} className={fitClassName}>
          <Button iconOnly square="md" variant="translucent" aria-label={FIT_LABEL} onClick={fitAvatar}>
            <img src={fitAvatarIcon} width={24} height={24} alt="" draggable={false} />
          </Button>
        </Tooltip>
      )}
    </>
  )
}
