// Only the Trigger Area swaps its editor placeholder to the box or sphere model that follows `shape`.
// Matched on the file name, so a renamed copy counts.
const TRIGGER_AREA_SCRIPT = /(^|\/)TriggerArea\.tsx$/i;

export const isTriggerAreaScript = (path: string): boolean => TRIGGER_AREA_SCRIPT.test(path);

export function triggerAreaPlaceholderSrc(src: string, shape: unknown): string {
  const file = shape === 'sphere' ? 'trigger-area-sphere.glb' : 'trigger-area.glb';
  return src.replace(/[^/]+\.glb$/i, file);
}
