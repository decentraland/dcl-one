export const SWIPE_THRESHOLD_PX = 50

export function swipeStep(dx: number, dy: number) {
  if (Math.abs(dx) < SWIPE_THRESHOLD_PX || Math.abs(dx) <= Math.abs(dy)) return 0
  return dx < 0 ? 1 : -1
}
