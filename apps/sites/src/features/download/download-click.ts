import { collectCampaignParams, type CampaignParams } from "@/core/lib/telemetry/campaign-params";
import { sendLegacyDeferred, type LegacyAudit, type LegacySession } from "@/core/lib/telemetry/legacy-click";
import { track } from "@/core/lib/telemetry/track";

import { legacyMacArch, type LegacyMacArch } from "./legacy-mac-arch";

// Mirrors the legacy `Click` for download CTAs. Warehouse reads these rows by exact `place` and `download_target` values, so names stay byte-for-byte.

export type DownloadClickPlace =
  | "Landing Hero"
  | "landing-hero-epic"
  | "landing-hero-platform-switch"
  | "Landing Come Hang Out"
  | "come-hang-out"
  | "come-hang-out-platform-switch"
  | "Download"
  | "download-page"
  | "Creators Hero"
  | "Creator Hub Success Footer";

export type DownloadTarget = "desktop_installer" | "epic" | "app_store" | "google_play" | "creator_hub";

export type DownloadClickOs = "Android" | "iOS" | "Windows" | "macOS";

export type DownloadClick = {
  place: DownloadClickPlace;
  event?: "Download";
  download_target: DownloadTarget;
  os?: DownloadClickOs;
};

type DownloadClickProps = CampaignParams &
  DownloadClick & {
    click_id?: string;
    clicked_at?: number;
    mac_arch?: LegacyMacArch;
  } & LegacyAudit;

export type DownloadClickOptions = {
  /**
   * A `useDownloadClick` control is a conversion, sent even on exempt sessions and bots as the legacy beacon did. A `useTrackClick` control is not.
   */
  conversion?: boolean;
  correlate?: boolean;
};

export const DOWNLOAD_CLICK_STORAGE_KEY = "downloadFunnel:lastClick";

type Correlation = { click_id: string; clicked_at: number };

function uuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (char) => {
    const random = Math.floor(Math.random() * 16);
    return (char === "x" ? random : (random & 0x3) | 0x8).toString(16);
  });
}

function recordCorrelation(): Correlation {
  const correlation = { click_id: uuid(), clicked_at: Date.now() };
  try {
    sessionStorage.setItem(DOWNLOAD_CLICK_STORAGE_KEY, JSON.stringify(correlation));
  } catch {
    // Private mode or a full quota.
  }
  return correlation;
}

export type DownloadClickSession = LegacySession;

/**
 * Sends the legacy `Click` for a download control, merging the URL's `utm_*`, then the correlation, then the control's attributes.
 *
 * `track_deferred` is true when the click came before the analytics was ready. A conversion is sent at once; any other click waits for readiness, and a bot or exempt session never sends it.
 */
export function trackDownloadClick(
  click: DownloadClick,
  session: DownloadClickSession,
  { conversion = true, correlate = true }: DownloadClickOptions = {},
): void {
  try {
    const arch = legacyMacArch();
    const base = {
      ...collectCampaignParams(),
      ...(correlate ? recordCorrelation() : {}),
      ...click,
      ...(arch ? { mac_arch: arch } : {}),
    };
    sendLegacyDeferred(
      (audit, ctx) => {
        const props: DownloadClickProps = { ...base, ...audit };
        track("Click", props, ctx);
      },
      session,
      { conversion },
    );
  } catch {
    // Telemetry never breaks a download.
  }
}
