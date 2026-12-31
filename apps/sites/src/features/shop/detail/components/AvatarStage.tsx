import { useEffect, useState } from "react";
import { AvatarStage as Stage, type AvatarStageProps } from "@dcl/one-ui/apps/shop/preview";
import { REMOTE_FLAG, useRemoteFlagState } from "@dcl/one-ui/apps/shop/remote-flags";
import type { PreviewDeviceState } from "@shop/detail/lib/frameRenderer";
import { keepsSnapshot } from "../lib/keepsSnapshot";
import { usePreviewDeviceState } from "../lib/previewDevice";
import { usePreviewFallbackReport } from "../../market/lib/funnelEvents";

export default function AvatarStage(props: Omit<AvatarStageProps, "device" | "unityFlag">) {
  // Read on the client only: the device decides whether anything can draw. Only the Unity fallback reads its flag, and
  // only on a full device.
  const device = usePreviewDeviceState();
  const unityFlag = useRemoteFlagState(REMOTE_FLAG.unityWearablePreview, device?.full === true);
  const fallback = usePreviewFallbackReport();
  const noWebgl = device?.webgl === false;
  useEffect(() => {
    if (noWebgl) fallback("no-webgl");
  }, [noWebgl, fallback]);
  return <Stage {...props} device={device} unityFlag={unityFlag} onRendererFailed={(renderer) => fallback(renderer === "bevy" ? "bevy-failed" : "unity-failed")} />;
}

/**
 * Bevy or the page's still picture, never Unity: neither the Unity flag nor the device probe is read. Without WebGL, with
 * Data Saver on or on a 2G/3G connection nothing mounts, so the module is not downloaded, and the still picture shows.
 * Read on the client, once; until then nothing mounts and the cover shows.
 */
export function BevyStage(props: Omit<AvatarStageProps, "device" | "unityFlag">) {
  const [device, setDevice] = useState<PreviewDeviceState | null>(null);
  useEffect(() => setDevice({ webgl: !keepsSnapshot(), full: false }), []);
  return <Stage {...props} device={device} unityFlag={false} />;
}
