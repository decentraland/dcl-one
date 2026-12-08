// Generated from the reference measurement (the render compare's baseline); do not edit by hand. The tests read
// `MEASURED` through fixtures/reference-vfx.ts. Per effect, over its puffs: the median, quartiles, puff count and
// the median's standard error (bootstrap) of
//  - visible_ms: how long a puff shows, in whole capture frames 65 to 70 ms apart;
//  - firstLumpSize: m, the median size of a puff's lumps clear of the avatar (a lump's larger side, seen from the
//    side) on the first capture frame the puff shows, 0 to 67 ms after its spawn.
import type { Stat } from './reference-vfx'

export const MEASURED = {
  walk: {
    visible_ms: { median: 134.0, p25: 133.0, p75: 200.7, n: 22, se: 18.2 } as Stat,
    firstLumpSize: { median: 0.175, p25: 0.132, p75: 0.221, n: 18, se: 0.024 } as Stat,
  },
  jog: {
    visible_ms: { median: 133.0, p25: 99.0, p75: 166.0, n: 19, se: 11.3 } as Stat,
    firstLumpSize: { median: 0.211, p25: 0.133, p75: 0.257, n: 17, se: 0.035 } as Stat,
  },
  run: {
    visible_ms: { median: 135.0, p25: 133.0, p75: 201.0, n: 17, se: 25.1 } as Stat,
    firstLumpSize: { median: 0.229, p25: 0.195, p75: 0.295, n: 15, se: 0.029 } as Stat,
  },
  jump: {
    visible_ms: { median: 201.0, p25: 199.2, p75: 201.7, n: 18, se: 4.8 } as Stat,
    firstLumpSize: { median: 0.157, p25: 0.082, p75: 0.270, n: 17, se: 0.043 } as Stat,
  },
  landing: {
    visible_ms: { median: 200.5, p25: 134.0, p75: 213.0, n: 14, se: 20.7 } as Stat,
    firstLumpSize: { median: 0.205, p25: 0.136, p75: 0.228, n: 14, se: 0.020 } as Stat,
  },
  airJumpRing: {
    visible_ms: { median: 200.0, p25: 134.0, p75: 213.0, n: 17, se: 19.2 } as Stat,
  },
} as const
