// The reference client's movement effects as numbers, to check this scene's configs against (locomotion-vfx-reference
// .test.ts). Three kinds of source:
//  - `code`: the reference client's effect settings, read from its source;
//  - `seen`: read by hand from its frames: a fixed side camera, bursts of 20 frames 65 to 70 ms apart at 1920x1080;
//  - `measured` (reference-measured.ts): values measured from the reference client's frames, the particles found by
//    their change against the burst's background, over every burst.
// Units: metres, seconds, milliseconds (`_ms`).
//
// Measured lumps are the reference's lit meshes, so a "lump size" is the larger of a lump's width and height as seen
// from the side, and a visible time is quantised by the frame spacing (about 67 ms). Where a puff is, how high it
// rises, its colour and the ring's width over time depend on the avatar, the texture and the display: they show only
// in the running client, not in these numbers.
import { MEASURED } from './reference-measured'

export type Stat = { median: number; p25: number; p75: number; n: number; se: number }
export type Range = [number, number]

export const FRAME_SPACING_MS = 67

export const REFERENCE = {
  // every lump of the dust and the ring: a mesh turned as the others are, set no start angle and no angular velocity,
  // and the simulation integrates none (degrees, degrees per second)
  lumps: {
    code: { startAngle: 0, angularVelocity: 0 },
  },
  walk: {
    code: { lifetime: [0.1, 0.3] as Range },
    seen: { lumpSize: [0.06, 0.22] as Range }, // one lump
    measured: MEASURED.walk,
  },
  jog: {
    seen: { lumpSize: [0.06, 0.18] as Range },
    measured: MEASURED.jog,
  },
  run: {
    seen: { lumpSize: [0.16, 0.26] as Range },
    measured: MEASURED.run,
  },
  jump: {
    code: { interval: 0.25 }, // the least time between two jump puffs
    seen: { lumpSize: [0.12, 0.26] as Range },
    measured: MEASURED.jump,
  },
  landing: {
    code: { interval: 0.25 },
    measured: MEASURED.landing,
  },
  airJumpRing: {
    code: { lifetime: [0.1, 0.3] as Range },
    seen: { goneBy: 0.243 }, // s after the air jump
    measured: MEASURED.airJumpRing,
  },
  gliderWind: {
    // emits only while gliding faster than 1 m/s; a streak is a trail that lives `lifetime`
    code: { lifetime: 1.6 },
    seen: {
      streaks: [3, 4] as Range, // seen at once, both sides
      width: 0.02,
      length: [2, 4] as Range,
    },
  },
} as const
