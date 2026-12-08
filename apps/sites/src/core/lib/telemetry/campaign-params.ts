export const CAMPAIGN_PARAM_KEYS = ["utm_org", "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"] as const;

export type CampaignParamKey = (typeof CAMPAIGN_PARAM_KEYS)[number];
export type CampaignParams = Partial<Record<CampaignParamKey, string>>;

const MAX_CAMPAIGN_VALUE_LENGTH = 256;

export function normalizeCampaignParamValue(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_")
    .replace(/[^a-z0-9_-]/g, "")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, MAX_CAMPAIGN_VALUE_LENGTH);
}

export function collectCampaignParams(search?: string): CampaignParams {
  const params = new URLSearchParams(search ?? (typeof window !== "undefined" ? window.location.search : ""));
  const collected: CampaignParams = {};
  for (const key of CAMPAIGN_PARAM_KEYS) {
    const value = params.get(key);
    const normalized = value ? normalizeCampaignParamValue(value) : "";
    if (normalized) collected[key] = normalized;
  }
  return collected;
}
