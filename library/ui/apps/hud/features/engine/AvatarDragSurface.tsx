// AvatarDragSurface — the page's own hold on the engine's preview avatar: a drag layer and optional
// wide-view control, both positioned by the page. The layer turns the avatar on drag, lets it
// coast after release (avatarTurner), and passes the wheel to the camera.
// The bridge scene's onMouseDragLocked doesn't reach the preview in every host, so the page
// batches drag and wheel motion once a frame and the scene applies it.
//
// The scene handles Backpack scroll and pan. Both pages use onZoom for wide view, and the Shop uses it
// for wheel zoom too. Unmounting gives back the last zoom sent, even with a change waiting for its frame.
// Either way the turn is given back on unmount, coasting stopped, so the next page starts at its own facing
// and framing.

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { GeneralZoomIn, GeneralZoomOut, Tooltip } from '@dcl/one-ui'
import { ControlButton } from '../../design/ControlButton'
import { PREVIEW_MAX_ZOOM, PREVIEW_MIN_ZOOM, PREVIEW_SCROLL_PER_NOTCH } from '@explorer-core/engine/protocol'
import { createAvatarTurner, type AvatarTurner } from './avatarTurner'
import styles from './AvatarDragSurface.module.css'

/** How fast the wheel zooms: the zoom scales by e^(−deltaY × this) per wheel event. */
const ZOOM_PER_DELTA = 0.0015
/** A notch of the wheel, as the browser reports it: in pixels, and in lines. */
const WHEEL_PX_PER_NOTCH = 100
const WHEEL_LINES_PER_NOTCH = 3

const nextFrame = (run: () => void): number =>
  typeof requestAnimationFrame === 'function' ? requestAnimationFrame(run) : (setTimeout(run, 16) as unknown as number)
const cancelFrame = (id: number): void => {
  if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id)
  else clearTimeout(id)
}

export function AvatarDragSurface({
  onRotate,
  onZoom,
  wideClassName,
  framePreview,
  onScroll,
  onPan,
  className
}: {
  /** Turns the avatar by these degrees about its vertical axis. */
  onRotate: (degrees: number) => void
  /** Zooms the camera to this many times the framing in use, PREVIEW_MIN_ZOOM to PREVIEW_MAX_ZOOM, keeping the height
   *  `anchor` of the camera's view (0 its top, 1 its bottom) where it is (the scene widens a zoomed-out view about the feet). */
  onZoom?: (zoom: number, anchor: number) => void
  /** Supply the position of the wide-view control to show it. */
  wideClassName?: string
  /** The Backpack normally frames the selected category. Wide view always frames the whole body. */
  framePreview?: (wide: boolean) => void
  /** The wheel turned by `delta`: PREVIEW_SCROLL_PER_NOTCH a notch, positive to zoom in. Given, the wheel goes
   *  here and not to `onZoom`. */
  onScroll?: (delta: number) => void
  /** The right button dragged `dy` pixels down, measured as the page lays this layer out (before any scale
   *  the page is drawn at). Without it the right button does nothing here. */
  onPan?: (dy: number) => void
  className?: string
}): React.JSX.Element {
  const [wide, setWide] = useState(false)
  useEffect(() => {
    framePreview?.(wide)
  }, [framePreview, wide])

  const handlers = useRef({ onRotate, onZoom, onScroll, onPan })
  handlers.current = { onRotate, onZoom, onScroll, onPan }
  const self = useRef<HTMLDivElement>(null)
  // The pointer dragging, and where it was when the last move was counted: the left button turns, the right pans.
  const drag = useRef<{ pointer: number; x: number; y: number; pan: boolean } | null>(null)
  // The zoom the wheel asks for, and the last one sent: unmounting resets what the scene has, the latter.
  const zoom = useRef(1)
  const sent = useRef(1)
  // The turn, which counts the degrees it sent: given back on unmount.
  const turner = useRef<AvatarTurner | null>(null)
  turner.current ??= createAvatarTurner((degrees) => handlers.current.onRotate(degrees))
  const pending = useRef({ dy: 0, wheel: 0, zoom: null as number | null, anchor: 0.5, frame: 0 })

  const flush = (): void => {
    const p = pending.current
    p.frame = 0
    if (p.zoom != null) {
      handlers.current.onZoom?.(p.zoom, p.anchor)
      sent.current = p.zoom
    }
    if (p.wheel !== 0) handlers.current.onScroll?.(p.wheel)
    if (p.dy !== 0) handlers.current.onPan?.(p.dy)
    p.dy = 0
    p.wheel = 0
    p.zoom = null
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
      if (sent.current !== 1) handlers.current.onZoom?.(1, 0.5)
    },
    []
  )

  const release = (pointer: number): void => {
    if (drag.current?.pointer === pointer) drag.current = null
  }

  // Use the same bounded camera zoom as the wheel. A new selection replaces any
  // wheel motion still queued for the next frame.
  const toggleWide = (): void => {
    pending.current.zoom = null
    pending.current.wheel = 0
    pending.current.dy = 0
    zoom.current = sent.current = wide ? 1 : PREVIEW_MIN_ZOOM
    onZoom?.(zoom.current, 0.5)
    setWide(!wide)
  }

  const surface = (
    <div
      ref={self}
      className={`${styles.surface} ${className ?? ''}`.trim()}
      aria-hidden="true"
      data-testid="avatar-drag-surface"
      onPointerDown={(e) => {
        const pan = e.button === 2 && !wide && handlers.current.onPan != null
        if (e.button !== 0 && !pan) return
        if (drag.current != null) return
        drag.current = { pointer: e.pointerId, x: e.clientX, y: e.clientY, pan }
        // Kept while the pointer leaves the avatar mid-drag, as a turntable is.
        e.currentTarget.setPointerCapture?.(e.pointerId)
      }}
      onPointerMove={(e) => {
        const d = drag.current
        if (d == null || d.pointer !== e.pointerId) return
        if (d.pan && wide) return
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
          // Wide view is already at the widest framing. The first inward notch restores
          // the category before the scene takes over the wheel again.
          if (wide) {
            // A trackpad can send several events before React commits the restored view.
            if (notches < 0 && zoom.current === PREVIEW_MIN_ZOOM) toggleWide()
            return
          }
          // Wheel up (a negative deltaY) zooms in.
          pending.current.wheel -= notches * PREVIEW_SCROLL_PER_NOTCH
          schedule()
          return
        }
        // Backpack tabs without scene scrolling leave the wheel alone.
        if (onZoom == null || framePreview != null) return
        const next = Math.min(PREVIEW_MAX_ZOOM, Math.max(PREVIEW_MIN_ZOOM, zoom.current * Math.exp(-e.deltaY * ZOOM_PER_DELTA)))
        if (next === zoom.current) return
        setWide(next === PREVIEW_MIN_ZOOM)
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
      {onZoom && wideClassName && (
        <Tooltip appearance="hud" side="right" label="Wide avatar view" className={wideClassName}>
          <ControlButton size="lg" variant="solid" aria-label="Wide avatar view" active={wide} onClick={toggleWide}>
            {wide ? <GeneralZoomIn size={20} /> : <GeneralZoomOut size={20} />}
          </ControlButton>
        </Tooltip>
      )}
    </>
  )
}
