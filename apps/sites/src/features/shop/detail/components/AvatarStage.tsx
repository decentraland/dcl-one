import { useEffect, useState } from "react";
import { AvatarStage as Stage, type AvatarStageProps } from "@dcl/one-ui/apps/shop/preview";
import { REMOTE_FLAG, useRemoteFlagState } from "@dcl/one-ui/apps/shop/remote-flags";
import type { PreviewDeviceState } from "@shop/detail/lib/frameRenderer";
import { pickRenderer } from "../lib/pickRenderer";
import { usePreviewDeviceState } from "../lib/previewDevice";

export default function AvatarStage(props: Omit<AvatarStageProps, "device" | "unityFlag">) {
  // Read on the client only: the device decides whether anything can draw. Only the Unity fallback reads its flag, and
  // only on a full device.
  const device = usePreviewDeviceState();
  const unityFlag = useRemoteFlagState(REMOTE_FLAG.unityWearablePreview, device?.full === true);
  return <Stage {...props} device={device} unityFlag={unityFlag} />;
}

/**
 * Bevy or the page's still picture, never Unity: neither the Unity flag nor the device probe is read. WebGL is read on
 * the client, once; until then nothing mounts and the cover shows.
 */
export function BevyStage(props: Omit<AvatarStageProps, "device" | "unityFlag">) {
  const [device, setDevice] = useState<PreviewDeviceState | null>(null);
  useEffect(() => setDevice({ webgl: pickRenderer().reason !== "no-webgl", full: false }), []);
  return <Stage {...props} device={device} unityFlag={false} />;
}
