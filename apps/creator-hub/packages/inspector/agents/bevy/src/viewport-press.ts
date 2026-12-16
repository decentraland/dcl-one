/**
 * A left-button press on the viewport that grabbed no gizmo handle. What is under it is known a
 * frame or more later, and is picked only after the release: until then the press can still
 * become an area selection, which must not select what it started on.
 *
 * Pure and SDK-free so the inspector's unit tests can import it
 * (`src/lib/renderer/bevy/agent-viewport-press.spec.ts`); this project has no test runner of
 * its own.
 */
export interface ViewportPress<Hit> {
  start(): void;
  /** What the press landed on. */
  resolve(hit: Hit): void;
  cancel(): void;
  /** Call once per frame. `released` is true on the frame the press ends. */
  update(isUp: boolean): { released: boolean; pick: Hit | null };
}

export function createViewportPress<Hit>(): ViewportPress<Hit> {
  let held = false;
  let hit: Hit | null = null;
  return {
    start: () => {
      held = true;
      hit = null;
    },
    resolve: resolved => {
      hit = resolved;
    },
    cancel: () => {
      held = false;
      hit = null;
    },
    update: isUp => {
      const released = held && isUp;
      if (released) held = false;
      if (held || hit === null) return { released, pick: null };
      const pick = hit;
      hit = null;
      return { released, pick };
    },
  };
}
