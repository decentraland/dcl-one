
import type { DiscoverPlace } from '../places/placesApi'
import { isRoad, isWorldPlace } from './mapApi'
import { parseParcel, type Vec2 } from './mapCoords'

export interface Home {
  parcel: Vec2 | null
  world: string | null
}

export const NO_HOME: Home = { parcel: null, world: null }

export function homeOf(scene: { realm: string | null; parcel: string; pinned: boolean } | null): Home {
  if (scene == null || !scene.pinned) return NO_HOME
  if (scene.realm != null) return { parcel: null, world: scene.realm }
  return { parcel: parseParcel(scene.parcel), world: null }
}

export function isHomePlace(home: Home, place: DiscoverPlace): boolean {
  if (isWorldPlace(place)) return home.world === place.world_name
  const at = home.parcel
  if (home.world != null || at == null) return false
  if (place.positions.length > 0) return place.positions.some((p) => p === `${at.x},${at.y}`)
  const base = parseParcel(place.base_position)
  return base != null && base.x === at.x && base.y === at.y
}

export function isHomeParcel(home: Home, parcel: Vec2 | null): boolean {
  return home.world == null && parcel != null && home.parcel != null && home.parcel.x === parcel.x && home.parcel.y === parcel.y
}

/**
 * The map's place panel and the minimap's Set as Home must agree. A place is home when any of its parcels is;
 * a road also when the parcel it was picked at is, but the minimap counts a road, or a parcel with no place, only on the home parcel itself.
 */
export function isPlacePanelHome(home: Home, place: DiscoverPlace, origin: Vec2 | null): boolean {
  return isHomePlace(home, place) || (isRoad(place.title) && isHomeParcel(home, origin))
}

export function placeHomeTarget(place: DiscoverPlace, origin: Vec2 | null): { realm: string | null; parcel: Vec2 } | null {
  if (isWorldPlace(place)) return place.world_name != null ? { realm: place.world_name, parcel: { x: 0, y: 0 } } : null
  const parcel = isRoad(place.title) && origin != null ? origin : parseParcel(place.base_position)
  return parcel != null ? { realm: null, parcel } : null
}

export function isStandingInHome(home: Home, world: string | null, parcel: Vec2, place: DiscoverPlace | null): boolean {
  if (world != null) return home.world != null && home.world.toLowerCase() === world.toLowerCase()
  if (place != null && !isRoad(place.title)) return isHomePlace(home, place)
  return isHomeParcel(home, parcel)
}
