// The reference client's movement effects as numbers, to check this scene's configs against (locomotion-vfx-reference
// .test.ts). Two kinds of source:
//  - `code`: the reference client's effect settings, read from its source;
//  - `seen`: measured from its frames: a fixed side camera, bursts of 20 frames 65 to 70 ms apart at 1920x1080, the
//    particles found by their change against the burst's background. `range` values were read by hand from a first
//    set of bursts; `median`/`p25`/`p75` over `n` puffs come from the same measurement code run on every burst
//    (walk 10, jog 6, run 4, standing jump and landing 18, air jump 14 bursts), `se` is the median's standard error
//    (bootstrap).
// Units: metres, seconds, milliseconds (`_ms`), metres a second, particles a second.
//
// Measured lumps are the reference's lit meshes, so a "lump size" is the larger of a lump's width and height as seen
// from the side, and a visible time is quantised by the frame spacing (about 67 ms).

export type Stat = { median: number; p25: number; p75: number; n: number; se: number }
export type Range = [number, number]

export const FRAME_SPACING_MS = 67

export const REFERENCE = {
  walk: {
    code: { burst: 5, lifetime: [0.1, 0.3] as Range, speed: 2 },
    seen: {
      lumpSize: [0.06, 0.22] as Range, // one lump
      clusterSize: 0.28, // lumps together, at most
      top: [0.3, 0.7] as Range, // above the ground
      alongPath: [0.25, 0.48] as Range, // spread either way along the path
      visible_ms: [90, 220] as Range,
      stepInterval: 0.5,
    },
    measured: {
      lumpSize: { median: 0.159, p25: 0.104, p75: 0.19, n: 19, se: 0.017 } as Stat,
      visible_ms: { median: 134, p25: 133, p75: 200, n: 22, se: 19 } as Stat,
    },
  },
  jog: {
    seen: { lumpSize: [0.06, 0.18] as Range, clusterSize: 0.29, top: [0.44, 0.52] as Range, visible_ms: [90, 160] as Range,
      stepInterval: 0.333 },
    measured: {
      lumpSize: { median: 0.203, p25: 0.129, p75: 0.267, n: 16, se: 0.034 } as Stat,
      visible_ms: { median: 133.5, p25: 67, p75: 199.5, n: 20, se: 19 } as Stat,
    },
  },
  run: {
    seen: {
      lumpSize: [0.16, 0.26] as Range, clusterSize: 0.44, top: [0.22, 0.57] as Range, visible_ms: [130, 230] as Range,
      behindAvatarAfter: { seconds: 0.2, metres: 2 }, // the puff, behind the running avatar
      stepInterval: 0.267,
    },
    measured: {
      lumpSize: { median: 0.229, p25: 0.195, p75: 0.295, n: 15, se: 0.028 } as Stat,
      visible_ms: { median: 135, p25: 133, p75: 201, n: 17, se: 26 } as Stat,
    },
  },
  jump: {
    code: { interval: 0.25 }, // the least time between two jump puffs
    seen: { lumps: [3, 4] as Range, lumpSize: [0.12, 0.26] as Range, visible_ms: 200 }, // most of it gone by then
    measured: {
      lumpSize: { median: 0.122, p25: 0.081, p75: 0.25, n: 18, se: 0.04 } as Stat,
      visible_ms: { median: 201, p25: 199, p75: 202, n: 18, se: 3 } as Stat,
    },
  },
  landing: {
    code: { interval: 0.25 },
    seen: {
      standing: { lumps: 2, lumpSize: 0.06, visible_ms: 90 },
      running: { lumps: 4, top: 0.78, visible_ms: 150 },
    },
    measured: {
      lumpSize: { median: 0.191, p25: 0.129, p75: 0.217, n: 14, se: 0.026 } as Stat,
      visible_ms: { median: 200, p25: 134, p75: 209, n: 15, se: 28 } as Stat,
    },
  },
  airJumpRing: {
    code: { count: 20, radius: 0.2, speed: 2, lifetime: [0.1, 0.3] as Range },
    // the ring's diameter after the air jump, s; gone by 0.243 s
    seen: { diameter: [[0.031, 0.35], [0.111, 0.66], [0.177, 1.21]] as [number, number][], goneBy: 0.243 },
    measured: {
      // across the ring on the first and second frames it is seen
      firstAcross: { median: 0.746, p25: 0.497, p75: 0.979, n: 19, se: 0.118 } as Stat,
      secondAcross: { median: 1.155, p25: 1.062, p75: 1.243, n: 15, se: 0.052 } as Stat,
      visible_ms: { median: 200, p25: 134, p75: 207, n: 19, se: 24 } as Stat,
    },
  },
  gliderWind: {
    // emits only while gliding faster than 1 m/s, in the glider's space (the streaks move with it)
    code: { rate: 10, lifetime: 1.6, speed: 5, edgeRadius: 1, trail: 1 },
    seen: {
      streaks: [3, 4] as Range,
      spacing: 0.2, // between streaks, up and down
      behindGlider: [0.5, 1] as Range, // where a streak starts
      height: 2.6, // above the avatar's feet: the glider's
      width: 0.02,
      length: [2, 4] as Range,
      opacity: 0.5, // at most
    },
  },
} as const
