// A drone shot over a LAND card's map: while the card is hovered or focused, photo tiles around the LAND
// fade in over the map with the LAND outlined, and the shot zooms in slowly. The host plans the shot (which
// tiles, where); the card loads them on its first hover only. A shot that comes out mostly black (an area the
// capture missed) is never shown, and the map stays.

import { useEffect, useRef, useState, type CSSProperties } from 'react'

import styles from './ShopLandAerial.module.css'

/** A drone shot: its size and everything in it in parcels from its top-left corner. */
export type ShopLandAerialShot = {
  /** The shot's width and height in parcels. A card shows its middle, as wide as the card allows. */
  width: number
  height: number
  /** Photo tiles, each a square of `size` parcels. */
  tiles: readonly { key: string; url: string; left: number; top: number; size: number }[]
  /** The LAND's parcels, each one parcel square; any shape, an estate's included. */
  parcels: readonly { left: number; top: number }[]
}

/** The share of dark pixels over the LAND past which the shot is taken for a missed capture. */
const DARK_SHARE = 0.7
/** Sample pixels across the shot's width for that check. */
const SAMPLE_WIDTH = 96

/** The outline of a set of unit cells: one segment per side a cell does not share with another cell. */
export function outlineSegments(parcels: readonly { left: number; top: number }[]): string {
  const cells = new Set(parcels.map((p) => `${p.left},${p.top}`))
  const has = (x: number, y: number) => cells.has(`${x},${y}`)
  const d: string[] = []
  for (const { left: x, top: y } of parcels) {
    if (!has(x, y - 1)) d.push(`M${x} ${y}h1`)
    if (!has(x, y + 1)) d.push(`M${x} ${y + 1}h1`)
    if (!has(x - 1, y)) d.push(`M${x} ${y}v1`)
    if (!has(x + 1, y)) d.push(`M${x + 1} ${y}v1`)
  }
  return d.join('')
}

/** Whether most of the LAND's pixels in the loaded tiles are black; false when the pixels cannot be read. */
function mostlyDark(shot: ShopLandAerialShot, images: HTMLImageElement[]): boolean {
  try {
    const scale = SAMPLE_WIDTH / shot.width
    const canvas = document.createElement('canvas')
    canvas.width = SAMPLE_WIDTH
    canvas.height = Math.max(1, Math.round(shot.height * scale))
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return false
    shot.tiles.forEach((tile, i) => {
      const img = images[i]
      if (img?.naturalWidth) ctx.drawImage(img, tile.left * scale, tile.top * scale, tile.size * scale, tile.size * scale)
    })
    let dark = 0
    let all = 0
    for (const p of shot.parcels) {
      const x = Math.floor(p.left * scale)
      const y = Math.floor(p.top * scale)
      const side = Math.max(1, Math.floor(scale))
      const data = ctx.getImageData(x, y, side, side).data
      for (let i = 0; i < data.length; i += 4) {
        all++
        if ((data[i] ?? 0) + (data[i + 1] ?? 0) + (data[i + 2] ?? 0) < 60) dark++
      }
    }
    return all > 0 && dark / all > DARK_SHARE
  } catch {
    // a tile served without CORS taints the canvas: show the shot rather than guess
    return false
  }
}

/** The shot over a card's artwork, following hover and keyboard focus on the card (its `<article>`). */
export function ShopLandAerial({
  shot,
  label,
  buy = false
}: {
  shot: ShopLandAerialShot
  /** Text over the shot's bottom left: the LAND's coordinates. */
  label?: string
  /** A call to buy over its bottom right; the card itself is the link. */
  buy?: boolean
}) {
  const root = useRef<HTMLSpanElement | null>(null)
  const [active, setActive] = useState(false)
  // loaded on the first hover or focus, then kept, so a second hover shows the shot at once
  const [armed, setArmed] = useState(false)
  const [state, setState] = useState<'loading' | 'ready' | 'dark'>('loading')
  const images = useRef<HTMLImageElement[]>([])
  const settled = useRef(0)

  useEffect(() => {
    const card = root.current?.closest('article')
    if (!card) return
    const on = () => {
      setArmed(true)
      setActive(true)
    }
    const off = () => setActive(card.matches(':hover') || card.contains(document.activeElement))
    // focus moves out of the card after focusout: look once it has landed
    const blur = () => queueMicrotask(off)
    card.addEventListener('pointerenter', on)
    card.addEventListener('pointerleave', off)
    card.addEventListener('focusin', on)
    card.addEventListener('focusout', blur)
    return () => {
      card.removeEventListener('pointerenter', on)
      card.removeEventListener('pointerleave', off)
      card.removeEventListener('focusin', on)
      card.removeEventListener('focusout', blur)
    }
  }, [])

  // a new shot (another LAND, another capture) loads again
  useEffect(() => {
    settled.current = 0
    images.current = []
    setState('loading')
  }, [shot])

  const settle = () => {
    settled.current++
    if (settled.current < shot.tiles.length) return
    setState(mostlyDark(shot, images.current) ? 'dark' : 'ready')
  }

  if (!shot.tiles.length) return null
  return (
    <span
      ref={root}
      className={styles.root}
      data-active={(active && state === 'ready') || undefined}
      data-state={state}
      aria-hidden="true"
      style={{ '--shot-aspect': `${shot.width} / ${shot.height}`, '--shot-ratio': shot.width / shot.height } as CSSProperties}
    >
      {armed && state !== 'dark' ? (
        <span className={styles.shot}>
          {shot.tiles.map((tile, i) => (
            <img
              key={tile.key}
              ref={(img) => {
                if (img) images.current[i] = img
              }}
              className={styles.tile}
              src={tile.url}
              alt=""
              draggable={false}
              decoding="async"
              crossOrigin="anonymous"
              onLoad={settle}
              onError={settle}
              style={{
                left: `${(tile.left / shot.width) * 100}%`,
                top: `${(tile.top / shot.height) * 100}%`,
                width: `${(tile.size / shot.width) * 100}%`,
                height: `${(tile.size / shot.height) * 100}%`
              }}
            />
          ))}
          <svg className={styles.outline} viewBox={`0 0 ${shot.width} ${shot.height}`} preserveAspectRatio="none">
            <path d={outlineSegments(shot.parcels)} />
          </svg>
        </span>
      ) : null}
      {label ? <span className={styles.label}>{label}</span> : null}
      {buy ? <span className={styles.buy}>Buy</span> : null}
    </span>
  )
}
