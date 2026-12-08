// The place Donate names for where the player stands, from the engine's `sceneInfo`: a Genesis City parcel, or a World by its name and the parcel stood on (a World can hold several scenes).
import type { DonatePlace } from '../../hostContract'
import { parseParcel } from '../map/mapCoords'

const WORLD = /(?:^|\/)([a-z0-9][a-z0-9.-]*\.eth)\/?$/i

export function donatePlaceOf(info: { parcel?: { x: number; y: number }; realm?: string; genesis?: boolean; preview?: boolean }): DonatePlace | null {
  if (info.preview) return null
  if (info.genesis) return info.parcel ? { parcel: { x: info.parcel.x, y: info.parcel.y } } : null
  const world = info.realm?.match(WORLD)?.[1]
  if (!world) return null
  return { world: world.toLowerCase(), ...(info.parcel ? { parcel: { x: info.parcel.x, y: info.parcel.y } } : {}) }
}

export function donatePlaceOfListing(place: { world_name?: string | null; base_position?: string | null }): DonatePlace | null {
  if (place.world_name) return { world: place.world_name.toLowerCase() }
  const base = parseParcel(place.base_position)
  return base ? { parcel: base } : null
}

/** The scene Donate's place is taken from (its realm and hash), or null where it names none (a parcel with no scene included). */
export function donateSceneKey(info: Parameters<typeof donatePlaceOf>[0] & { scene?: string }): string | null {
  return info.scene && donatePlaceOf(info) ? `${info.realm ?? ''}|${info.scene}` : null
}
