/** When the editor gizmo (and the spawn-point handle) is drawn and reacts to the pointer. Pure and SDK-free so the inspector's unit tests can import it. */
export interface GizmoVisibilityState {
  editingEnabled: boolean;
  hasTarget: boolean;
  modeDrawsHandles: boolean;
}

/** True while the gizmo is anchored to its target and drawn. With editing off (Interact on) it is hidden but its state keeps updating, so re-enabling draws the latest selection. The `/highlight` outline is not governed by this. */
export function isGizmoActive(state: GizmoVisibilityState): boolean {
  return state.editingEnabled && state.hasTarget && state.modeDrawsHandles;
}
