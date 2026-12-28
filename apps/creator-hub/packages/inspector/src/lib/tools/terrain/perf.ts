/**
 * User Timing entries for the terrain tool, so a profile or a test harness can read how long
 * opening, a brush step, a preview update and a save take (`performance.getEntriesByName`).
 * Names start with `terrain:`.
 */
export const perfNow = (): number =>
  typeof performance === 'undefined' ? Date.now() : performance.now();

export function perfMeasure(name: string, start: number): void {
  if (typeof performance === 'undefined' || typeof performance.measure !== 'function') return;
  try {
    performance.measure(`terrain:${name}`, { start, end: performance.now() });
  } catch {
    // An engine without measure options: no entry.
  }
}
