// What a realm report says about the realm, and what the HUD and the bridge conclude from it. Pure, so the page and the
// bridge scene decide each from the same code.

import type { RealmKind, SatelliteView } from './generated/index'

// The satellite map Genesis City's own realm advertises (`configurations.map.satelliteView` in its `/about`). The
// advertisement names a url this node never fetches, and a deployment may leave it out.
export const GENESIS_SATELLITE_VIEW: SatelliteView = {
  version: 'v1',
  baseUrl: 'https://genesis.city/map/latest',
  suffixUrl: '.jpg',
  topLeftOffset: { x: -2, y: -6 }
}

export function isGenesisSatelliteView(view: SatelliteView | null): boolean {
  return view !== null && view.baseUrl === GENESIS_SATELLITE_VIEW.baseUrl
}

/** What a realm report says of the realm (`RealmInfoMessage`). */
export interface RealmReport {
  /** The kind of realm; null until the engine has set one, undefined from an engine that reports none. */
  realmKind?: RealmKind | null
  satelliteView: SatelliteView | null
}

/**
 * Whether the realm is Genesis City: one that lists no scenes and is not a project in development. A World lists its
 * scenes, and a local scene is a project. It decides travel and visits: the realm a place is reached in, the warning
 * that the map leaves the world, a recorded visit. An engine that reports no kind leaves it to the advertised map's url.
 */
export function isGenesisRealm(realm: RealmReport): boolean {
  return realm.realmKind === undefined ? isGenesisSatelliteView(realm.satelliteView) : realm.realmKind === 'genesisCity'
}

/**
 * Whether the map draws Genesis City's imagery (the satellite and parcel styles, the deep-zoom tiles, the place
 * markers, the player marker): a Genesis City realm that advertises a satellite map. A node that advertises none, as the
 * island and journey postures do, keeps the engine's own view.
 */
export function drawsGenesisImagery(realm: RealmReport): boolean {
  return isGenesisRealm(realm) && realm.satelliteView !== null
}
