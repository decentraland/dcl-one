// The signed-in visitor's live avatar in the NAMEs hero: the wearable-preview drawing their profile in the snapshot's
// box, with the hero's fixed camera so it stands where the snapshot does. Babylon only: Unity frames the avatar larger
// (the crop would cut its head off) and costs ~18 MB on a first visit. It starts once the page has loaded and gone
// idle, so it never competes with the first paint, and not at all without WebGL, with Data Saver on or on a 2G/3G
// connection: there the snapshot stays. Until the preview has drawn, and if it fails, the snapshot is what shows.

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { SHOP_NAMES_HERO_CAMERA } from "@dcl/one-ui";
import { AvatarStage } from "@dcl/one-ui/apps/shop/preview";
import { afterLoadIdle } from "@/data/lib/creators/idle";
import { pickRenderer } from "../detail/lib/pickRenderer";

type Connection = { saveData?: boolean; effectiveType?: string };

/** The connections that keep the snapshot (Network Information API `effectiveType`). */
const SLOW_CONNECTIONS = new Set(["slow-2g", "2g", "3g"]);

/**
 * Whether this visit keeps the snapshot: no WebGL, Data Saver on, or a slow connection. Read once, when the preview
 * would start. Browsers without `navigator.connection` (Safari, Firefox) are judged by WebGL alone.
 */
export function keepsSnapshot(): boolean {
  if (pickRenderer().reason === "no-webgl") return true;
  const connection = (navigator as Navigator & { connection?: Connection }).connection;
  if (connection?.saveData === true) return true;
  return connection?.effectiveType !== undefined && SLOW_CONNECTIONS.has(connection.effectiveType);
}

export default function NamesLiveAvatar({ account, snapshot }: { account: string; snapshot: ReactNode }) {
  // Nothing until the page has loaded and gone idle: the server's HTML and the first render draw the snapshot alone.
  const [device, setDevice] = useState<"lite" | "none" | null>(null);
  useEffect(() => afterLoadIdle(() => setDevice(keepsSnapshot() ? "none" : "lite")), []);
  const options = useMemo(
    () => ({
      urns: [],
      profile: account,
      type: "avatar" as const,
      disableBackground: true,
      disableFadeEffect: true,
      ...SHOP_NAMES_HERO_CAMERA,
    }),
    [account],
  );
  return <AvatarStage device={device} unityFlag={false} bevyFlag={false} options={options} cover={snapshot} unavailable={snapshot} />;
}
