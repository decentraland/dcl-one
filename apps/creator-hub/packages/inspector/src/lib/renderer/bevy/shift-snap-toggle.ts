/**
 * Holding Shift inverts the Snap panel during a drag. The shared snapManager itself is
 * flipped, since the reverse channel re-snaps every preview and commit through it.
 * The previous state is restored on release and on disconnect.
 */

export interface ShiftSnapToggleOptions {
  /** True while Shift is held in the viewport, not in an inspector field. */
  isShift(): boolean;
  onShiftChange(cb: () => void): () => void;
  snap: { isEnabled(): boolean; setEnabled(enabled: boolean): void };
}

export function createShiftSnapToggle(options: ShiftSnapToggleOptions): () => void {
  const { snap } = options;
  let restoreTo: boolean | null = null;

  const sync = () => {
    if (options.isShift()) {
      if (restoreTo !== null) return;
      restoreTo = snap.isEnabled();
      snap.setEnabled(!restoreTo);
    } else if (restoreTo !== null) {
      snap.setEnabled(restoreTo);
      restoreTo = null;
    }
  };

  const off = options.onShiftChange(sync);
  return () => {
    off();
    if (restoreTo !== null) {
      snap.setEnabled(restoreTo);
      restoreTo = null;
    }
  };
}
