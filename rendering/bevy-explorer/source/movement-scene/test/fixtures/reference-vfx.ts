// The reference client's movement effects as numbers, to check this scene's configs against (locomotion-vfx-reference
// .test.ts). Three kinds of source:
//  - `code`: the reference client's effect settings, read from its source;
//  - `seen`: read by hand from its frames: a fixed side camera, bursts of 20 frames 65 to 70 ms apart at 1920x1080;
//  - `measured` (reference-measured.ts, generated): the same frames' particles found by their change against the
//    burst's background, over every burst, by the measurement code the render compare runs on this scene's effects.
// Units: metres, seconds, milliseconds (`_ms`).
//
// Measured lumps are the reference's lit meshes, so a "lump size" is the larger of a lump's width and height as seen
// from the side, and a visible time is quantised by the frame spacing (about 67 ms). Where a puff is, how high it
// rises, its colour and the ring's width over time depend on the avatar, the texture and the display: the render
// compare checks those, not these numbers.
import { MEASURED } from './reference-measured'

export type Stat = { median: number; p25: number; p75: number; n: number; se: number }
export type Range = [number, number]

export const FRAME_SPACING_MS = 67

export const REFERENCE = {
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
    // the hand-read lump (0.06 m) came from one burst: the measured middle half of the first-seen lumps stands for it
    seen: { lumpSize: [MEASURED.landing.firstLumpSize.p25, MEASURED.landing.firstLumpSize.p75] as Range },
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
