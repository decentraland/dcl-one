// The signed-in visitor's live avatar in the NAMEs hero: this site's Bevy avatar preview drawing their profile in the
// snapshot's box, with the hero's fixed camera so it stands where the snapshot does. Bevy only: no Unity fallback, which
// frames the avatar larger (the crop would cut its head off) and costs ~18 MB on a first visit. It starts after the page's
// load event (or 10 s, if it hasn't fired) and an idle callback, so it doesn't compete with the page's own loading, and
// not at all without WebGL, with Data Saver on or on a 2G/3G connection: those visits get the snapshot as soon as the
// page runs. The others see an empty box until the preview has drawn, and the avatar fades in then: the still picture
// never shows first only to be swapped for the live one. If the preview fails, or hasn't drawn within
// `LIVE_AVATAR_WAIT_MS` of its start, the snapshot takes its place for the rest of the visit.

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { AvatarStage } from "@dcl/one-ui/apps/shop/preview";
import type { PreviewDeviceState } from "@shop/detail/lib/frameRenderer";
import { afterLoadIdle } from "@/data/lib/creators/idle";
import { keepsSnapshot } from "../detail/lib/keepsSnapshot";

/**
 * The Bevy preview's camera that frames the live avatar as the full-body snapshot frames it, so the swap from the
 * snapshot doesn't jump: aimed from the avatar's feet rather than fitted to each outfit, the head at the snapshot's
 * height and size. No floor shadow or glow, which the snapshot has none of. Calibrated to `.stage` in
 * `ShopNamesHero.module.css`, the 1:2 box the snapshot fills (473x946 on desktop, 288x576 up to 1535px, 349x698 on
 * phones). The framing is relative to that box, so one camera serves every size; a change to the box's proportions, or
 * to the snapshot's framing inside it, needs a new calibration.
 */
const NAMES_HERO_CAMERA = { disableAutoCenter: true, offsetY: 1, zoomScale: 0.765, shadow: "off", glow: "off" } as const;

/**
 * How long the preview may take to draw before the snapshot takes its place, counted from its start and only while the
 * page is visible: an empty box for longer reads as broken. A preview that draws later is not shown.
 */
export const LIVE_AVATAR_WAIT_MS = 10_000;

export default function NamesLiveAvatar({ account, snapshot }: { account: string; snapshot: ReactNode }) {
  // The server's HTML and the first render draw an empty box: the snapshot right after for a visit that keeps it, the
  // preview only once the page has loaded and gone idle. A light device: after Bevy, the snapshot, never Unity.
  const [device, setDevice] = useState<PreviewDeviceState | null>(null);
  useEffect(() => {
    // Read once, on mount, so the visits that keep the snapshot don't wait for the preview's start to get it.
    if (keepsSnapshot()) {
      setDevice({ webgl: false, full: false });
      return;
    }
    return afterLoadIdle(() => setDevice({ webgl: true, full: false }));
  }, []);
  const options = useMemo(
    () => ({
      urns: [],
      profile: account,
      type: "avatar" as const,
      disableBackground: true,
      disableLoader: true,
      disableAutoRotate: true,
      hideControls: true,
      ...NAMES_HERO_CAMERA,
    }),
    [account],
  );
  return (
    <AvatarStage
      device={device}
      unityFlag={false}
      options={options}
      unityMode="marketplace"
      unavailable={snapshot}
      hiddenUntilDrawn
      decorative
      drawDeadlineMs={LIVE_AVATAR_WAIT_MS}
    />
  );
}
