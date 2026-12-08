// Which renderer draws a Shop avatar in its preview iframe: the Bevy avatar preview where its flag allows it, then
// wearable-preview's Unity where that flag does, then Babylon.

export type FrameRenderer = "bevy" | "unity" | "babylon";

export function frameRenderer(
  full: boolean,
  flags: { bevy: boolean | null; unity: boolean | null },
  failed: { bevy: boolean; unity: boolean },
): FrameRenderer | null {
  if (!full) return "babylon";
  if (flags.bevy === null || flags.unity === null) return null;
  if (flags.bevy && !failed.bevy) return "bevy";
  if (flags.unity && !failed.unity) return "unity";
  return "babylon";
}

export function rendererOptions(renderer: FrameRenderer, mode: "marketplace" | "builder") {
  return { bevy: renderer === "bevy" || undefined, unity: renderer === "unity" || undefined, unityMode: renderer === "babylon" ? undefined : mode };
}
