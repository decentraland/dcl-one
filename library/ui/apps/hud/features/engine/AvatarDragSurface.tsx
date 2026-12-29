// The HUD batches pointer input once per frame because some hosts do not forward
// locked drags to the scene. Backpack delegates scroll and pan to the scene.
// Shop sends zoom directly and resumes from the scale returned by Fit.

import { useLayoutEffect, useRef, useState } from 'react'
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
const FADE_PX = 32
export const previewFadeStyle = { '--preview-fade': `${FADE_PX}px` } as React.CSSProperties

const nextFrame = (run: () => void): number =>
  typeof requestAnimationFrame === 'function' ? requestAnimationFrame(run) : (setTimeout(run, 16) as unknown as number)
const cancelFrame = (id: number): void => {
  if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id)
  else clearTimeout(id)
}

export type FitPreview = {
  panel: ScreenRect
  inset: number
  button: { x: number; y: number }
  lastZoom: number
  updated: (zoom: number, update: 'reframe' | 'reset') => void
  applied: (zoom: number, cancelled?: boolean) => void
}

export type ZoomPreview = (zoom: number, anchor: number, request?: 'outfit' | FitPreview) => void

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
  onZoom?: ZoomPreview
  /** Supply the position of the fit button to show it. */
  fitClassName?: string
  /** Use whole-body scale for built-in looks when the engine cannot measure the outfit. */
  fitAtNormalSize?: boolean
  /** The worn items, independent of catalogue refreshes and selection. */
  lookKey?: string
  /** The Backpack normally frames the selected category. Fitting starts from the whole body. */
  framePreview?: (wholeBody: boolean, outfitChanged?: boolean) => void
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
  // Only a fitted Backpack view intercepts pan and the first inward scroll.
  const fitted = useRef(false)
  const fitting = useRef<number | null>(null)
  const activeFit = useRef<number | null>(null)
  const [busy, setBusy] = useState(false)
  const finishFit = (): void => {
    if (fitting.current == null) return
    window.clearTimeout(fitting.current)
    fitting.current = null
    setBusy(false)
  }
  // Unmounting resets the last zoom sent, even when a newer wheel event is queued.
  const zoom = useRef(1)
  const sent = useRef(1)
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
      finishFit()
      handlers.current.onZoom?.(p.zoom, p.anchor)
      activeFit.current = null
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

  // Undo rotation and zoom before the next page claims the preview in its layout effect.
  useLayoutEffect(
    () => () => {
      const p = pending.current
      if (p.frame !== 0) cancelFrame(p.frame)
      p.frame = 0
      const turn = turner.current
      turn?.stop()
      const turned = turn?.turned() ?? 0
      if (turned !== 0) handlers.current.onRotate(-turned)
      if (sent.current !== 1 || fitting.current != null || activeFit.current != null) handlers.current.onZoom?.(1, 0.5)
      activeFit.current = null
      finishFit()
    },
    []
  )

  const release = (pointer: number): void => {
    if (drag.current?.pointer === pointer) drag.current = null
  }

  const previousLook = useRef(lookKey)
  const previousFrame = useRef(framePreview)
  // Changing the outfit or category resets framing but preserves rotation.
  useLayoutEffect(() => {
    clearCameraInput()
    // A category change takes precedence if both arrive in the same render.
    const outfitChanged = lookKey !== previousLook.current && previousFrame.current === framePreview
    previousLook.current = lookKey
    previousFrame.current = framePreview
    // The bridge sees Backpack changes before the resolved item list reaches the HUD.
    // An intervening Fit already belongs to the new look.
    if (framePreview && outfitChanged && (activeFit.current != null || fitting.current != null)) return
    activeFit.current = null
    fitted.current = false
    zoom.current = 1
    if (sent.current !== 1 || fitting.current != null) {
      if (outfitChanged) handlers.current.onZoom?.(1, 0.5, 'outfit')
      else handlers.current.onZoom?.(1, 0.5)
    }
    finishFit()
    sent.current = 1
    if (outfitChanged) framePreview?.(false, true)
    else framePreview?.(false)
  }, [lookKey, framePreview])

  const fitAvatar = (event: React.MouseEvent<HTMLButtonElement>): void => {
    releasePointerFocus(event)
    if (fitting.current != null) return
    clearCameraInput()
    const scale = fitAtNormalSize ? 1 : PREVIEW_MIN_ZOOM
    const surface = self.current
    const panel = surface?.getBoundingClientRect()
    if (!surface?.offsetHeight || !panel?.width || !panel.height) {
      framePreview?.(true)
      fitted.current = framePreview != null
      zoom.current = sent.current = scale
      onZoom?.(scale, 0.5)
      return
    }
    const unit = panel.height / surface.offsetHeight
    const top = Math.max(0, panel.top)
    const button = event.currentTarget.getBoundingClientRect()
    // Backpack has a centered Randomize row at the button's height. Shop only has the corner button.
    const bottom = Math.min(panel.bottom, window.innerHeight, framePreview ? button.top : panel.bottom)
    // Avoid flashing the spinner for a measurement that completes in the next frame.
    const timer = window.setTimeout(() => setBusy(true), 200)
    activeFit.current = null
    fitting.current = timer
    onZoom?.(scale, 0.5, {
      panel: { x: panel.left, y: top, width: panel.width, height: bottom - top },
      inset: FADE_PX * unit,
      button: { x: button.left, y: button.top },
      lastZoom: sent.current,
      updated: (value, update) => {
        if (activeFit.current !== timer) return
        if (update === 'reset') {
          activeFit.current = null
          fitted.current = false
          clearCameraInput()
        }
        zoom.current = sent.current = value
      },
      applied: (value, cancelled) => {
        if (fitting.current !== timer) return
        finishFit()
        if (cancelled) return
        activeFit.current = timer
        fitted.current = framePreview != null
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
        // The first inward scroll returns to the category even on tabs without wheel zoom.
        if (fitted.current) {
          if (e.deltaY < 0) {
            pending.current.zoom = 1
            pending.current.anchor = 0.5
            schedule()
          }
          return
        }
        if (handlers.current.onScroll != null) {
          const notches = e.deltaMode === 1 ? e.deltaY / WHEEL_LINES_PER_NOTCH : e.deltaY / WHEEL_PX_PER_NOTCH
          if (notches === 0) return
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
        finishFit()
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
          <Button iconOnly square="md" variant="translucent" aria-label={FIT_LABEL} loading={busy} onClick={fitAvatar}>
            <img src={fitAvatarIcon} width={24} height={24} alt="" draggable={false} />
          </Button>
        </Tooltip>
      )}
    </>
  )
}
