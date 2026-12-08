import type { Vec2 } from './mapCoords'

/**
 * The parcel a multi-parcel place's marker sits on. Parcels are walked in order; one is taken when it is nearer the average
 * than the last recorded step (the distance from the previous choice, the origin for the first). Order matters, so it is not always the nearest to the middle.
 */
export function parcelsCenter(positions: readonly Vec2[]): Vec2 {
  let cx = 0
  let cy = 0
  for (const p of positions) {
    cx += p.x
    cy += p.y
  }
  cx /= positions.length
  cy /= positions.length

  let distance = Number.POSITIVE_INFINITY
  let center: Vec2 = { x: 0, y: 0 }
  for (const parcel of positions) {
    if (Math.hypot(cx - parcel.x, cy - parcel.y) < distance) {
      distance = Math.hypot(center.x - parcel.x, center.y - parcel.y)
      center = parcel
    }
  }
  return center
}
