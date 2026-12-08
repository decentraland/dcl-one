/**
 * Forwards wheel steps to the Bevy fly-camera's `zoom` op, which wasm cannot read from the DOM.
 * Free camera only: avatar mode keeps the wheel for its own orbit zoom. In free mode the
 * event is consumed in the capture phase so the hidden avatar camera's orbit does not drift.
 */

export interface WheelZoomBridgeOptions {
  engineWindow: Window;
  onZoom: (steps: number) => void;
  /** True while the fly-camera is engaged; avatar mode keeps the raw wheel. */
  isFreeCamera: () => boolean;
}

// One notch is ~100px or ~3 lines, one zoom step; trackpad pixel deltas give fractional steps.
const PIXELS_PER_STEP = 100;
const LINES_PER_STEP = 3;
const DOM_DELTA_LINE = 1;
const DOM_DELTA_PAGE = 2;

export function wheelDeltaToSteps(e: Pick<WheelEvent, 'deltaY' | 'deltaMode'>): number {
  if (!Number.isFinite(e.deltaY) || e.deltaY === 0) return 0;
  const notches =
    e.deltaMode === DOM_DELTA_PAGE
      ? Math.sign(e.deltaY)
      : e.deltaMode === DOM_DELTA_LINE
        ? e.deltaY / LINES_PER_STEP
        : e.deltaY / PIXELS_PER_STEP;
  return -notches;
}

export function createWheelZoomBridge(options: WheelZoomBridgeOptions): () => void {
  const { engineWindow, onZoom, isFreeCamera } = options;

  const onWheel = (e: WheelEvent) => {
    if (!isFreeCamera()) return;
    const steps = wheelDeltaToSteps(e);
    // Consume zero-delta wheels too, so the hidden avatar camera sees no wheel input.
    e.preventDefault();
    e.stopImmediatePropagation();
    if (steps === 0) return;
    onZoom(steps);
  };

  // Passive by default on window in Chromium; opt out so preventDefault works.
  const listenerOptions = { capture: true, passive: false };
  engineWindow.addEventListener('wheel', onWheel as EventListener, listenerOptions);

  return () => {
    engineWindow.removeEventListener('wheel', onWheel as EventListener, listenerOptions);
  };
}
