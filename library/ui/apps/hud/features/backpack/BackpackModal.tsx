// A menu page as a modal over the lobby (the Backpack, the Shop): the page's content in a centred
// frame over a dimmed lobby, with its own close button and no menu bar, so the lobby is still where
// you return to.

import { useLayoutEffect, useRef, useState } from 'react'
import { getHudScale, notifyHudScaleSubscribers, subscribeHudScale } from '@explorer-core/lib/hudScale'
import { Close, HeaderButton } from '../../design'
import { useSession } from '../session/SessionContext'
import { holeClip } from '@explorer-core/lib/holeClip'
import { useFocusTrap } from '../../lib/useFocusTrap'
import styles from './BackpackModal.module.css'

/** `page`: the Backpack's 1600×1000 frame. `wide`: the Shop's, 1740×910, as wide as its header needs, under the lobby's top bar. */
export type LobbyModalSize = 'page' | 'wide'

const WIDE = { width: 1740, height: 910 }

/**
 * The wide frame's own scale where the viewport can't hold it at the HUD's (a window under the scale's floor, 480px wide),
 * else null: the whole frame shrinks to fit, laid out as ever, so its header and pages stay whole and on screen.
 *
 * What measures the scaled layout (the engine's viewports, the Shop's stage) hears of a change of the HUD's scale and of
 * its own box, neither of which a change of the frame's own scale, or of its place, makes. So it is woken here, once
 * that change is in the DOM: after a new scale commits, and on any resize that moves the frame without changing it.
 */
function useFitScale(on: boolean): number | null {
  const [fit, setFit] = useState<number | null>(null)
  const current = useRef<number | null>(null)
  useLayoutEffect(() => {
    if (!on) return
    const measure = (fromScale: boolean): void => {
      const hud = getHudScale() || 1
      const next = Math.min(hud, window.innerWidth / WIDE.width, window.innerHeight / WIDE.height)
      const scale = next < hud ? next : null
      if (scale !== current.current) {
        current.current = scale
        setFit(scale)
      } else if (!fromScale) {
        // The same scale, the frame moved: the viewport is already resized, so it can be measured now.
        notifyHudScaleSubscribers()
      }
    }
    measure(false)
    // At the scale's floor a narrower window doesn't change the scale, so the frame reads the viewport itself.
    const onResize = (): void => measure(false)
    window.addEventListener('resize', onResize)
    const unsubscribe = subscribeHudScale(() => measure(true))
    return () => {
      window.removeEventListener('resize', onResize)
      unsubscribe()
    }
  }, [on])
  // A new scale in the DOM: everything that measures the scaled layout reads it again.
  useLayoutEffect(() => {
    if (on) notifyHudScaleSubscribers()
  }, [on, fit])
  return fit
}

export function BackpackModal({ label = 'Backpack', size = 'page', onClose, children }: { label?: string; size?: LobbyModalSize; onClose: () => void; children: React.ReactNode }): React.JSX.Element {
  const frameRef = useRef<HTMLDivElement>(null)
  const fit = useFitScale(size === 'wide')
  const { avatarPreviewRect: preview, avatarPreviewReady } = useSession()
  // Keyboard focus moves into the frame, Tab and Shift+Tab stay in it, and it goes back to the opener on close.
  useFocusTrap(frameRef, true)
  // the dim must not cover the engine's avatar, which shows through the frame's hole
  const hole = avatarPreviewReady && preview != null && frameRef.current != null ? modalHole(preview, frameRef.current) : null
  return (
    <div className={styles.root}>
      <div
        className={styles.dim}
        style={hole != null ? holeClip(hole.rect, hole.round) : undefined}
        onClick={(e) => {
          const frame = frameRef.current?.getBoundingClientRect()
          if (frame && e.clientX >= frame.left && e.clientX < frame.right && e.clientY >= frame.top && e.clientY < frame.bottom) return
          onClose()
        }}
        aria-hidden="true"
      />
      <div
        ref={frameRef}
        className={size === 'wide' ? `${styles.frame} ${styles.wide}` : styles.frame}
        style={fit != null ? ({ '--frame-scale': fit } as React.CSSProperties) : undefined}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        data-lobby-modal=""
        tabIndex={-1}
      >
        {children}
        <HeaderButton className={styles.close} aria-label="Close" onClick={onClose}>
          <Close size={12} />
        </HeaderButton>
      </div>
    </div>
  )
}

type Rect = { x: number; y: number; width: number; height: number }

// The layers under the modal open their hole a little wider than the page's own, so its
// anti-aliased edge blends into the engine's backdrop rather than the dark layers beneath.
const HOLE_BLEED = 2

/** The part of `rect` inside the modal frame (both in screen CSS px), widened by the bleed, or null. */
export function clip(rect: Rect, frame: DOMRect): Rect | null {
  const x = Math.max(rect.x - HOLE_BLEED, frame.left)
  const y = Math.max(rect.y - HOLE_BLEED, frame.top)
  const width = Math.min(rect.x + rect.width + HOLE_BLEED, frame.right) - x
  const height = Math.min(rect.y + rect.height + HOLE_BLEED, frame.bottom) - y
  return width > 0 && height > 0 ? { x, y, width, height } : null
}

/** The hole a layer under the modal opens for `rect`: the part inside the frame, rounded where it
 *  reaches one of the frame's own rounded corners. */
export function modalHole(rect: Rect, frameEl: HTMLElement): { rect: Rect; round: { topLeft: number; topRight: number; bottomRight: number; bottomLeft: number } } | null {
  const frame = frameEl.getBoundingClientRect()
  const hole = clip(rect, frame)
  if (hole == null) return null
  const radius = (parseFloat(getComputedStyle(frameEl).borderTopLeftRadius) || 0) * (frame.width / (frameEl.offsetWidth || frame.width || 1))
  const left = hole.x <= frame.left
  const top = hole.y <= frame.top
  const right = hole.x + hole.width >= frame.right
  const bottom = hole.y + hole.height >= frame.bottom
  return {
    rect: hole,
    round: {
      topLeft: left && top ? radius : 0,
      topRight: right && top ? radius : 0,
      bottomRight: right && bottom ? radius : 0,
      bottomLeft: left && bottom ? radius : 0
    }
  }
}
