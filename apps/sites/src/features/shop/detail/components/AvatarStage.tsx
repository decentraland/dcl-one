import { AvatarStage as Stage, type AvatarStageProps } from "@dcl/one-ui/apps/shop/preview";
import { REMOTE_FLAG, useRemoteFlagState } from "@dcl/one-ui/apps/shop/remote-flags";
import { usePreviewDeviceState } from "../lib/previewDevice";

export default function AvatarStage(props: Omit<AvatarStageProps, "device" | "unityFlag">) {
  // Read on the client only: the device decides whether anything can draw. Only the Unity fallback reads its flag, and
  // only on a full device.
  const device = usePreviewDeviceState();
  const unityFlag = useRemoteFlagState(REMOTE_FLAG.unityWearablePreview, device?.full === true);
  return <Stage {...props} device={device} unityFlag={unityFlag} />;
}
