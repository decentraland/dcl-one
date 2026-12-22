// The full map's layers as the minimap draws them: positions in world metres, which the minimap's
// own atlas layout takes, and when and where the route's destination stands on the minimap's edge.

import { ORIGIN_X, ORIGIN_Y, PARCEL_METERS, type ParcelRect } from '../map/atlas'
import { PARCEL_UNITS, type Vec2 } from '../map/mapCoords'

// The satellite imagery in the minimap's layer, laid out at `pxPerParcel` layout px per parcel:
// a parcel-space rect sits half a parcel right of and above its plain atlas place, as the base
// chunks always have.

/** Where a parcel-space rect (a base chunk, a detail tile) sits in the layer. */
export function layerBox(rect: ParcelRect, pxPerParcel: number): { left: number; top: number; size: number } {
  const half = pxPerParcel / 2
  return {
    left: (rect.xMin - ORIGIN_X) * pxPerParcel + half,
    top: (ORIGIN_Y - rect.yMax) * pxPerParcel - half,
    size: (rect.xMax - rect.xMin) * pxPerParcel
  }
}

/** The parcel-space square of imagery within `radius` layer px of the layer point (`x`, `y`), by
 *  `layerBox`'s placement: what the minimap shows around its centre. */
export function layerRect(x: number, y: number, radius: number, pxPerParcel: number): ParcelRect {
  const half = pxPerParcel / 2
  const cx = (x - half) / pxPerParcel + ORIGIN_X
  const cy = ORIGIN_Y - (y + half) / pxPerParcel
  const r = radius / pxPerParcel
  return { xMin: cx - r, xMax: cx + r, yMin: cy - r, yMax: cy + r }
}

/** A full-map position (map units, y up) in world metres. */
export function mapUnitsToMeters(pos: Vec2): { x: number; z: number } {
  return { x: (pos.x / PARCEL_UNITS + 1) * PARCEL_METERS, z: (pos.y / PARCEL_UNITS + 1) * PARCEL_METERS }
}

/** Whether a point `dx`, `dy` screen px from the centre of the square minimap, `half` px from
 *  centre to edge, lies off it: then its pin stands on the edge instead. */
export function offMap(dx: number, dy: number, half: number): boolean {
  return Math.max(Math.abs(dx), Math.abs(dy)) > half
}

/**
 * Where on the edge of the square minimap a direction points, as a fraction of the way from the
 * centre to the frame (the compass badges' rule): `dx` to the right and `dy` down, in screen px.
 */
export function edgePoint(dx: number, dy: number): { x: number; y: number } {
  const reach = Math.max(Math.abs(dx), Math.abs(dy))
  return reach === 0 ? { x: 0, y: 0 } : { x: dx / reach, y: dy / reach }
}
