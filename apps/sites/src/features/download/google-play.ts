import { collectCampaignParams } from "@/core/lib/telemetry/campaign-params";

export const GOOGLE_PLAY_BASE_URL = "https://play.google.com/store/apps/details?id=org.decentraland.godotexplorer";

export const GOOGLE_PLAY_DEFAULT_UTM = {
  utm_org: "dclrgl",
  utm_source: "fdn",
  utm_medium: "qr",
  utm_campaign: "dclpage",
  utm_content: "android",
} as const;

/**
 * Sets each `utm_*` on the base URL, then mirrors the final set into `referrer`, the one way the Play Install Referrer API sees the campaign.
 */
export function buildGooglePlayUrl(baseUrl: string, utmParams: Record<string, string>): string {
  const url = new URL(baseUrl);
  for (const [key, value] of Object.entries(utmParams)) url.searchParams.set(key, value);
  const referrer = new URLSearchParams();
  for (const [key, value] of url.searchParams.entries()) {
    if (key.startsWith("utm_")) referrer.append(key, value);
  }
  // URLSearchParams percent-encodes the nested query (`utm_org%3D…%26…`), the form the API expects.
  url.searchParams.set("referrer", referrer.toString());
  return url.toString();
}

export function googlePlayHref(search = ""): string {
  return buildGooglePlayUrl(GOOGLE_PLAY_BASE_URL, { ...GOOGLE_PLAY_DEFAULT_UTM, ...collectCampaignParams(search) });
}
