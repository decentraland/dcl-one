// The celebration of a finished purchase: the page a cart's purchase ends on and the purchase dialogs' success.
import { useEffect, useRef } from 'react'

import { useMediaQuery } from '../../hooks/useMediaQuery'

const COLORS = ['#ff2d55', '#ff7439', '#ffc95b', '#34ce77', '#ffc9d5', '#fcfcfc', '#dd9aff']

/** The pull down and the air's drag, in px and seconds: a piece shoots up, slows within a second and falls at 170px/s. */
const DRAG = 2.4
const FALL = 170
/** How long after the first pieces the last ones leave, in seconds. */
const BURST = 0.9
/** Each piece's life in seconds, its last one fading. Long enough to fall from the top of a tall window. */
const LIFE = 7

type Piece = {
  born: number
  x: number
  y: number
  vx: number
  vy: number
  /** Its turn in the plane, and its tumble, which narrows it as paper seen from its edge. */
  turn: number
  turning: number
  tumble: number
  tumbling: number
  sway: number
  swaying: number
  width: number
  height: number
  color: string
  round: boolean
}

const between = (from: number, to: number) => from + Math.random() * (to - from)

/** The pieces, half from each lower corner, each thrown at its own point of the window so that they fill it evenly. */
function pieces(width: number, height: number): Piece[] {
  const count = Math.round(Math.min(260, Math.max(110, width / 5)))
  return Array.from({ length: count }, (_, i) => {
    const left = i % 2 === 0
    const reach = between(0.02, 0.62) * width
    const rise = between(0.35, 0.95) * height
    const round = Math.random() < 0.25
    const size = between(9, 15)
    return {
      born: (i / count) * BURST,
      x: left ? -10 : width + 10,
      y: height * 0.9,
      vx: (left ? 1 : -1) * reach * DRAG,
      vy: -(rise * DRAG + FALL * 2.5),
      turn: between(0, Math.PI * 2),
      turning: between(-3, 3),
      tumble: between(0, Math.PI * 2),
      tumbling: between(4, 9),
      sway: between(0, Math.PI * 2),
      swaying: between(20, 60),
      width: round ? size * 0.8 : size,
      height: round ? size * 0.8 : size * between(0.5, 0.75),
      color: COLORS[Math.floor(Math.random() * COLORS.length)]!,
      round
    }
  })
}

/**
 * Confetti over its box, once, for about seven seconds. It moves by the time that passed, so it lasts the same on a 60Hz
 * and on a 120Hz screen. Nothing for a visitor who asked for reduced motion.
 */
export function ShopConfetti({ className }: { className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null)
  const play = !useMediaQuery('(prefers-reduced-motion: reduce)', true)
  useEffect(() => {
    const canvas = ref.current
    const ctx = canvas?.getContext?.('2d')
    if (!play || !canvas || !ctx) return
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const width = window.innerWidth
    const height = window.innerHeight
    canvas.width = width * dpr
    canvas.height = height * dpr
    const all = pieces(width, height)
    let raf = 0
    let last: number | undefined
    let time = 0
    const frame = (now: number) => {
      // The time drawn, not the clock's: a tab left and come back to goes on from where it was.
      const step = Math.min((now - (last ?? now)) / 1000, 0.05)
      last = now
      time += step
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, width, height)
      const slowed = Math.exp(-DRAG * step)
      let falling = false
      for (const piece of all) {
        const age = time - piece.born
        if (age > LIFE || piece.y > height + 20) continue
        falling = true
        if (age < 0) continue
        piece.vx *= slowed
        piece.vy = FALL + (piece.vy - FALL) * slowed
        piece.sway += 2.2 * step
        piece.x += (piece.vx + Math.cos(piece.sway) * piece.swaying) * step
        piece.y += piece.vy * step
        piece.turn += piece.turning * step
        piece.tumble += piece.tumbling * step
        const facing = Math.cos(piece.tumble)
        ctx.save()
        // Its back is a little darker than its front.
        ctx.globalAlpha = Math.min(1, LIFE - age) * (facing < 0 ? 0.75 : 1)
        ctx.translate(piece.x, piece.y)
        ctx.rotate(piece.turn)
        ctx.scale(1, Math.max(0.12, Math.abs(facing)))
        ctx.fillStyle = piece.color
        ctx.beginPath()
        if (piece.round) ctx.arc(0, 0, piece.width / 2, 0, Math.PI * 2)
        // Browsers from before 2023 may have no rounded rectangles.
        else if (ctx.roundRect) ctx.roundRect(-piece.width / 2, -piece.height / 2, piece.width, piece.height, 1.5)
        else ctx.rect(-piece.width / 2, -piece.height / 2, piece.width, piece.height)
        ctx.fill()
        ctx.restore()
      }
      if (falling) raf = requestAnimationFrame(frame)
      else ctx.clearRect(0, 0, width, height)
    }
    raf = requestAnimationFrame(frame)
    return () => cancelAnimationFrame(raf)
  }, [play])
  if (!play) return null
  return <canvas ref={ref} className={className} aria-hidden="true" data-testid="confetti" />
}
