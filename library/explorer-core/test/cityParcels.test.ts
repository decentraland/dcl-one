import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { isCityParcel } from '../features/map/cityParcels'

// The digest the service pins its own list to: services/catalyst/explore/src/api/world_manifest/universe.rs.
const CITY_DIGEST = '43f9f9bd031e6b1950fa5e8d15383072140f851906eeaf4312069591a21ade97'

describe('city parcels', () => {
  it('are the 92,598 the service holds', () => {
    const lines: string[] = []
    for (let x = -200; x <= 200; x++) {
      for (let y = -200; y <= 200; y++) if (isCityParcel({ x, y })) lines.push(`${x},${y}\n`)
    }
    expect(lines).toHaveLength(92_598)
    expect(createHash('sha256').update(lines.join('')).digest('hex')).toBe(CITY_DIGEST)
  })
})
