// Shared IO layout (f64 slots) between the engine host and any cell runtime (JS, AS, QuickJS).
export const IO = {
  ACCEPT: 0, MOVE_X: 1, MOVE_Y: 2, CAM_YAW: 3, JUMP: 4, SPRINT: 5, WALK: 6, JETPACK: 7,
  POS: 8, VEL: 11, GROUNDED: 14, NORMAL: 15, HAS_PLATFORM: 18, PLATFORM: 19, ZONE_COUNT: 22, ZONES: 23, ZONE_STRIDE: 6,
  DT: 47, OUT_VEL: 48, OUT_YAW: 51, OUT_ANIM: 52, SIZE: 64,
}
export const ANIMS = ['idle', 'walk', 'jog', 'run', 'jump', 'fall', 'jetpack']
