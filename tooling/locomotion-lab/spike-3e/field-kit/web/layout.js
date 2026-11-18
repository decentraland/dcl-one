// IO block of the movement cell (f64 slots), shared by the engine, glue/as-glue.ts and glue/cell-glue.ts.
// Contract: step(input, worldObservation, previousState, dt) -> intent + nextState. The engine keeps the
// accepted state and writes it into PREV before every call; the cell keeps nothing between ticks.
export const IO = {
  TEST: 0, // 0 normal; kit fault injection: 1 hang, 2 allocation bomb, 3 hidden state + trap, 4 non-finite output
  // input snapshot (per frame)
  MOVE_X: 1, MOVE_Y: 2, CAM_YAW: 3, JUMP: 4, SPRINT: 5, WALK: 6, JETPACK: 7,
  // world observation (per tick)
  POS: 8, VEL: 11, GROUNDED: 14, NORMAL: 15, HAS_PLATFORM: 18, PLATFORM: 19, ZONE_COUNT: 22, ZONES: 23, ZONE_STRIDE: 6,
  DT: 35,
  PREV: 36, // previous state, STATE_SLOTS
  OUT_VEL: 50, OUT_YAW: 53, OUT_ANIM: 54, // intent
  NEXT: 55, // next state, STATE_SLOTS
};
// state slots (offsets from PREV / NEXT)
export const ST_ = { MODE: 0, GAIT: 1, VEL: 2, YAW: 5, JUMP_HELD: 6, JET_HELD: 7, FUEL: 8, AIR: 9, TIME: 10, HAS_GROUNDED_AT: 11, GROUNDED_AT: 12 };
export const STATE_SLOTS = 13;
export const IN_END = IO.PREV + STATE_SLOTS; // slots [0, IN_END) are inputs
export const OUT_BASE = IO.OUT_VEL;
export const OUT_END = IO.NEXT + STATE_SLOTS; // slots [OUT_BASE, OUT_END) are outputs
export const SLOTS = 72;
export const MODES = ["ground", "air", "jetpack"];
export const GAITS = ["walk", "jog", "run"];
export const ANIMS = ["idle", "walk", "jog", "run", "jump", "fall", "jetpack"];
export const FIXED_DT = 0.02; // 50 Hz
export const JUMP_SPEED = 6.2; // creator/controller.ts TUNING.jumpSpeed (used only to count jumps)
// Catch-up policy (Bevy Time<Virtual> default): frame delta clamped to MAX_DELTA_MS; every tick that fits runs.
export const MAX_DELTA_MS = 250;

// Limits (engine policy)
export const AS_FUEL = 1_000_000;      // per step, injected counter (~10x the controller's worst tick)
export const AS_INIT_FUEL = 10_000_000; // start function (top-level statements)
export const AS_MAX_PAGES = 256;       // 16 MiB memory cap
export const QJS_FUEL = 2_000_000;     // per step (~5x the worst QuickJS tick of this controller)
export const QJS_INIT_FUEL = 300_000_000; // runtime + context + evaluating the cell source
export const QJS_MAX_PAGES = 512;      // 32 MiB memory cap of the instance
export const MAX_SOURCE = 256 << 10;   // QuickJS cell source size limit
export const FUEL_MAX = 2_000_000_000; // "unlimited" fuel for the memory-cap check
