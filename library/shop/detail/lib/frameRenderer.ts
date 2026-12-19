// Which renderer draws a Shop avatar in its preview iframe: the Bevy avatar preview on every device with WebGL, then
// wearable-preview's Unity only after Bevy failed, where its flag is on and the device is a full one. Where neither
// can draw, the page keeps its still image.

export type FrameRenderer = "bevy" | "unity";

/** What the page knows of the device: WebGL at once, the full or light class once the device probe has answered. */
export type PreviewDeviceState = { webgl: boolean; full: boolean | null };

/**
 * Bevy first, with no wait for the flag or the probe. Unity only after Bevy failed, with `unity-wearable-preview` on and a
 * device pickRenderer calls full; a renderer that failed here is not asked for again. "none": show the still image.
 * Null: Bevy failed and the flag or the device class is not known yet, so nothing is mounted for now.
 */
export function frameRenderer(
  device: PreviewDeviceState,
  unityFlag: boolean | null,
  failed: { bevy: boolean; unity: boolean },
): FrameRenderer | "none" | null {
  if (!device.webgl) return "none";
  if (!failed.bevy) return "bevy";
  if (device.full === false) return "none";
  if (device.full === null || unityFlag === null) return null;
  return unityFlag && !failed.unity ? "unity" : "none";
}

/** The options that ask the iframe for this renderer. Unity's mode is Bevy's too. */
export function rendererOptions(
  renderer: FrameRenderer,
  mode: "marketplace" | "builder",
): { bevy?: true; unity?: true; unityMode: "marketplace" | "builder" } {
  return { bevy: renderer === "bevy" || undefined, unity: renderer === "unity" || undefined, unityMode: mode };
}
