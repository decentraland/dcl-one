import { collectCampaignParams, type CampaignParams } from "@/core/lib/telemetry/campaign-params";
import { track, withoutSensitiveParams } from "@/core/lib/telemetry/track";
import { trackedUserDropped } from "@/core/lib/telemetry/tracked-user";

import { DOWNLOAD_CLICK_STORAGE_KEY } from "./download-click";
import type { InstallerArch, InstallerOs } from "./installers";
import { legacyMacArch, type LegacyMacArch } from "./legacy-mac-arch";

// The legacy site's `download_started` on /download_success, with its names and values (decentraland/sites `createDownloadTracker`).

export type DownloadStart = {
  href: string;
  os: InstallerOs;
  arch: InstallerArch;
  revisit: number;
  /** Absent for the page's own start, as the legacy tracker left an unknown place out. */
  place?: "download-success-footer";
};

type DownloadStartedProps = CampaignParams & {
  href: string;
  os: "Windows" | "macOS";
  arch: InstallerArch;
  auth_state: "anonymous" | "authenticated";
  revisit: number;
  place?: "download-success-footer";
  click_id?: string;
  ms_since_click?: number;
  mac_arch?: LegacyMacArch;
  download_target: "desktop_installer";
  started_at: number;
  track_called_at: number;
  track_delivered_at: number;
  track_deferred: boolean;
};

const MAX_CLICK_AGE_MS = 30 * 60 * 1000;

/** The download `Click` this tab recorded in the last half hour, if any. */
function lastClick(now: number): { click_id: string; ms_since_click: number } | null {
  try {
    const stored = JSON.parse(sessionStorage.getItem(DOWNLOAD_CLICK_STORAGE_KEY) ?? "null") as Record<string, unknown> | null;
    if (typeof stored?.click_id !== "string" || typeof stored.clicked_at !== "number") return null;
    if (now - stored.clicked_at > MAX_CLICK_AGE_MS) return null;
    return { click_id: stored.click_id, ms_since_click: now - stored.clicked_at };
  } catch {
    return null;
  }
}

const legacyOs = (os: InstallerOs) => (os === "windows" ? "Windows" : "macOS");

/** This tab's earlier visits to the page for one installer: 0 on the first, counted on each call. */
export function countDownloadVisit(os: InstallerOs, arch: InstallerArch): number {
  try {
    const key = `downloadSuccess:visits:${legacyOs(os)}:${arch}`;
    const visits = Number(sessionStorage.getItem(key) ?? "0") || 0;
    sessionStorage.setItem(key, String(visits + 1));
    return visits;
  } catch {
    return 0;
  }
}

/** Sent at once, as a conversion: the visitor is about to leave for the installer. Nothing without a session id. */
export function trackDownloadStarted(start: DownloadStart, session: { sid: string; userId?: string | null }): void {
  try {
    if (!session.sid) return;
    const now = Date.now();
    const user = session.userId && !trackedUserDropped() ? session.userId : undefined;
    const arch = legacyMacArch();
    const props: DownloadStartedProps = {
      ...collectCampaignParams(),
      ...lastClick(now),
      ...(arch ? { mac_arch: arch } : {}),
      download_target: "desktop_installer",
      // An invite's wallet rides on the installer URL; it never rides on the event.
      href: withoutSensitiveParams(start.href),
      os: legacyOs(start.os),
      arch: start.arch,
      auth_state: user ? "authenticated" : "anonymous",
      revisit: start.revisit,
      ...(start.place ? { place: start.place } : {}),
      started_at: now,
      track_called_at: now,
      track_delivered_at: now,
      track_deferred: true,
    };
    track("download_started", props, { sid: session.sid, ...(user ? { userId: user } : {}), legacy: true, conversion: true });
  } catch {
    // Telemetry never breaks a download.
  }
}
