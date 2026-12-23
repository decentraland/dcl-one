/** Whether an editor tool owns the primary button (set by tool.ts, read by gizmo.tsx). */
let capturing = false;

export function isToolCapturingPointer(): boolean {
  return capturing;
}

export function setToolCapturingPointer(on: boolean): void {
  capturing = on;
}
