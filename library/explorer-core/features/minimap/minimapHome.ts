// The minimap menu's Set as Home: the World the player is in, or the Genesis City parcel they stand on. `isStandingInHome` (../map/home) tells whether they stand in it.

import { DEFAULT_REALM } from '@hud-host'
import type { Home } from '../map/home'
import type { Vec2 } from '../map/mapCoords'

export function minimapHomeTarget(linkRealm: string, parcel: Vec2): { realm: string; parcel: Vec2 } {
  return linkRealm === DEFAULT_REALM ? { realm: DEFAULT_REALM, parcel } : { realm: linkRealm, parcel: { x: 0, y: 0 } }
}

export function genesisStartParcel(home: Home): Vec2 {
  return home.parcel ?? { x: 0, y: 0 }
}
