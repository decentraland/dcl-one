// The place Donate names for where the player stands, from the engine's `sceneInfo`: a Genesis City parcel, or a
// World by its name and the parcel stood on (a World can hold several scenes). The host finds the scene there and
// the creator it names. A preview, a local realm or no scene gives none, so Donate doesn't show there.
import type { DonatePlace } from '../../hostContract'
import { parseParcel } from '../map/mapCoords'

/** A World's name in a realm: the realm itself, or its URL's last path segment, ending in `.eth`. */
const WORLD = /(?:^|\/)([a-z0-9][a-z0-9.-]*\.eth)\/?$/i

/** A World's name in its realm's address on a worlds server (`…/world/name.dcl.eth`). */
const WORLD_ADDRESS = /\/world\/([^/?#]+\.eth)\/?$/i

/** The World a scene report is in, lowercased; null where it names none. The address first: a worlds server may
 *  give a World's realm a name that is not the World's. */
export function worldOfScene(info: { realm?: string; baseUrl?: string }): string | null {
  const world = info.baseUrl?.match(WORLD_ADDRESS)?.[1] ?? info.realm?.match(WORLD)?.[1]
  return world?.toLowerCase() ?? null
}

export function donatePlaceOf(info: {
  parcel?: { x: number; y: number }
  realm?: string
  baseUrl?: string
  genesis?: boolean
  preview?: boolean
}): DonatePlace | null {
  if (info.preview) return null
  if (info.genesis) return info.parcel ? { parcel: { x: info.parcel.x, y: info.parcel.y } } : null
  const world = worldOfScene(info)
  if (!world) return null
  return { world, ...(info.parcel ? { parcel: { x: info.parcel.x, y: info.parcel.y } } : {}) }
}

/**
 * The place Donate names for a place picked on the map: a World by its name alone (the listing names no scene of
 * it), any other by the parcel it is based at.
 */
export function donatePlaceOfListing(place: { world_name?: string | null; base_position?: string | null }): DonatePlace | null {
  if (place.world_name) return { world: place.world_name.toLowerCase() }
  const base = parseParcel(place.base_position)
  return base ? { parcel: base } : null
}

/**
 * The scene Donate's place is taken from (its realm and hash), or null where it names none (a parcel with no
 * scene included). The engine reports every parcel crossed; the place is asked about again only when this changes.
 */
export function donateSceneKey(info: Parameters<typeof donatePlaceOf>[0] & { scene?: string }): string | null {
  return info.scene && donatePlaceOf(info) ? `${worldOfScene(info) ?? info.realm ?? ''}|${info.scene}` : null
}
