import type { AvatarTurnBounds } from '@explorer-core/engine/generated'
import { PREVIEW_MIN_ZOOM, type PreviewZoomRequest, type ScreenRect } from '@explorer-core/engine/protocol'

// The avatar preview's orthographic view, as plain arithmetic: the Shop's framings, and how far a zoomed view may
// move inside its framing.

/** The visible height of the view (metres, orthographic) and the height at the avatar it is centred on. */
export type Framing = { range: number; centerY: number }

/** The Shop's whole body in its 573×942 window, as the design's catalogue pages draw it: the avatar ~751px tall,
 *  its feet on the stage's floor logo (~970px down the screen). */
export const SHOP_FRAMING: Framing = { range: 4.9, centerY: 1.84 }
/** The Shop's Names pages draw the same avatar smaller and lower, with room over its head for the nametag: the
 *  design's Player at 91.9% of the catalogue's (842.9px tall against 917.4px), its box from 109px down the window
 *  rather than 1.4px above it. So the view is the catalogue's over 0.919, centred 0.42m higher. */
export const SHOP_NAMES_FRAMING: Framing = { range: 5.33, centerY: 2.26 }

/** The size of the engine's nametag over the Shop's avatar on Names, as a multiple of a player's: the design's tag
 *  is 54.066px tall in the 942px window. The engine's idle tag is 31.78 units tall (its 18-unit name at 1.21 line
 *  height, 5 units above and below), each unit 0.075% of the view's height under any camera. So
 *  (54.066 / 942) / (31.78 × 0.00075) ≈ 2.41. */
export const SHOP_NAMETAG_SCALE = 2.41

/** The view's centre moved `shift` metres up at zoom `z`: kept inside the framing zoomed in (none at zoom 1); zoomed
 *  out (`z` under 1), wherever keeps the feet (height 0) where the framing shows them, so the avatar shrinks onto the
 *  stage's floor and the wider view gains room above and beside it. */
export function shiftWithin(f: Framing, z: number, shift: number): number {
  if (z < 1) return f.centerY / z - f.centerY
  const room = (f.range - f.range / z) / 2
  return Math.max(-room, Math.min(room, shift))
}

/** The Backpack's camera, as the field of view (degrees) of a perspective camera that shows the same: the wheel
 *  steps in degrees. The whole body, the widest and the tightest view the wheel reaches, below which a drag moves
 *  the view up and down, and above which zooming out brings it back to the whole body's height. */
export const BACKPACK_FOV = { body: 26.5, widest: 27, tightest: 8, pan: 20, recentre: 10 }
/** Degrees per unit of the wheel's amount: about 3.5 a notch. */
const SCROLL_DEGREES = Math.pow(6, 0.7) / 6
/** How fast the view follows the wheel: the share of the way left that it covers is 1 − e^(−this × seconds). */
export const SCROLL_FOLLOW = 3.5

/** The flat ambient light of an avatar picture with no light of its own (the Backpack's, an
 *  outfit's thumbnail, a passport's), as a camera layer's `ambientBrightnessOverride`: light
 *  units at the player's default ambient setting, which scales it. These pictures are drawn with
 *  no tonemapping or bloom. The toon avatar is fully lit from a quarter of a unit up. An emote's
 *  prop is a PBR mesh, which flat ambient lights at 0.45 of its base colour for each unit, so 2.2
 *  units draw it in its own colours. */
export const FLAT_PREVIEW_AMBIENT = 2.2
/** Metres the view's centre moves per pixel dragged (on the 1080-high canvas, the avatar at twice its size). */
const PAN_PER_PX = (0.3 / 60) * 2

const halfTan = (fov: number): number => Math.tan((fov * Math.PI) / 360)
const smoothstep = (t: number): number => {
  const c = Math.min(1, Math.max(0, t))
  return c * c * (3 - 2 * c)
}

/** The orthographic view's height that shows what a camera of this field of view does, given the whole body's. */
export function rangeForFov(fov: number, bodyRange: number): number {
  return (bodyRange * halfTan(fov)) / halfTan(BACKPACK_FOV.body)
}

/** The field of view that shows what an orthographic view of this height does. */
export function fovForRange(range: number, bodyRange: number): number {
  return (Math.atan((range / bodyRange) * halfTan(BACKPACK_FOV.body)) * 360) / Math.PI
}

/** The field of view after the wheel turned by `delta` (6 a notch, positive zooms in), kept between the tightest
 *  and the widest. */
export function scrolledFov(fov: number, delta: number): number {
  if (!Number.isFinite(delta) || delta === 0) return fov
  const next = fov - delta * SCROLL_DEGREES
  return Math.min(BACKPACK_FOV.widest, Math.max(BACKPACK_FOV.tightest, next))
}

/** How far zooming from one field of view to another brings the view's centre to the whole body's height: 0 to 1. */
export function recentreShare(fromFov: number, toFov: number): number {
  if (toFov <= fromFov || toFov <= BACKPACK_FOV.recentre) return 0
  return smoothstep(smoothstep((toFov - BACKPACK_FOV.tightest) / (BACKPACK_FOV.widest - BACKPACK_FOV.tightest)))
}

/** The view's centre after zooming from one field of view to another: zooming out brings it toward the whole
 *  body's height, all the way at the widest view; zooming in leaves it. */
export function recentred(y: number, bodyY: number, fromFov: number, toFov: number): number {
  return y + (bodyY - y) * recentreShare(fromFov, toFov)
}

/** The view's centre after a drag of `dy` pixels down, kept between `min` and `max`: the view moves only while
 *  it is zoomed in. */
export function panned(y: number, dy: number, fov: number, bounds: { min: number; max: number }): number {
  if (!Number.isFinite(dy) || fov >= BACKPACK_FOV.pan) return y
  return Math.min(bounds.max, Math.max(bounds.min, y + dy * PAN_PER_PX))
}

type FitRequest = NonNullable<PreviewZoomRequest['fit']>

/** Keep the Shop panel, corner and fade in the resized viewport's CSS pixels. */
export function resizedFit(request: FitRequest, from: ScreenRect, to: ScreenRect): FitRequest {
  if (!(from.width > 0 && from.height > 0 && to.width > 0 && to.height > 0)) return request
  const width = to.width / from.width
  const height = to.height / from.height
  const point = ({ x, y }: { x: number; y: number }) => ({ x: to.x + (x - from.x) * width, y: to.y + (y - from.y) * height })
  const { panel, button, inset } = request
  return {
    ...request,
    panel: { ...point(panel), width: panel.width * width, height: panel.height * height },
    button: button && point(button),
    inset: inset * height
  }
}

/** Size the entire turn about the current floor pivot. The camera texture can extend
 *  behind the card, so its centre and the middle of the visible panel can differ. */
export function turnZoom(
  bounds: AvatarTurnBounds,
  camera: Framing,
  pitchDegrees: number,
  viewport: ScreenRect,
  focus: { scale: number; centre: number },
  { panel, inset, button }: FitRequest
): number | null {
  const { radius, top, bottom } = bounds
  if (!(radius > 0 && top > bottom && Number.isFinite(radius + top + bottom))) return null
  const ppm = viewport.height / (focus.scale * camera.range)
  const x = viewport.x + viewport.width / 2
  const floor = viewport.y + viewport.height * focus.centre + camera.centerY * Math.cos(pitchDegrees * Math.PI / 180) * ppm
  const left = Math.max(panel.x, viewport.x)
  const right = Math.min(panel.x + panel.width, viewport.x + viewport.width)
  const above = floor - Math.max(panel.y, viewport.y) - inset
  const below = Math.min(panel.y + panel.height, viewport.y + viewport.height) - floor
  const across = Math.min(x - left, right - x) - inset
  if (!(ppm > 0 && above > 0 && below > 0 && across > 0)) return null
  let scale = Math.min(1, across / (radius * ppm), top > 0 ? above / (top * ppm) : 1, bottom < 0 ? below / (-bottom * ppm) : 1)
  // The lower-right button only overlaps a turn that reaches both its left and top edges.
  if (button && bottom < 0) {
    const beside = (button.x - x) / (radius * ppm)
    const aboveButton = (button.y - floor) / (-bottom * ppm)
    scale = Math.min(scale, Math.max(beside, aboveButton))
  }
  // Bound the effect of an outlier vertex while allowing four times the ordinary wheel range.
  return Number.isFinite(scale) && scale > 0 ? Math.max(PREVIEW_MIN_ZOOM / 4, scale) : null
}
