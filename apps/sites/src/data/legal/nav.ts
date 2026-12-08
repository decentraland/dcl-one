import type { LegalIconName } from "@dcl/one-ui";

import type { LegalKey } from "./types";

export const LEGAL_SIDEBAR: readonly {
  key: LegalKey;
  slug: string;
  label: string;
  icon: LegalIconName;
}[] = [
  { key: "brand", slug: "brand", label: "Logo and Name", icon: "favorite" },
  { key: "content", slug: "content", label: "Content Policy", icon: "park" },
  { key: "ethics", slug: "ethics", label: "Code of Ethics", icon: "balance" },
  { key: "rewards", slug: "rewards-terms", label: "Rewards Program", icon: "cardGiftcard" },
  { key: "creatorFund", slug: "creator-fund-terms", label: "Creator Fund", icon: "paid" },
  { key: "credits", slug: "credits-terms", label: "Credits", icon: "token" },
  { key: "security", slug: "security", label: "Security", icon: "shield" },
  { key: "privacy", slug: "privacy", label: "Privacy Policy", icon: "vpnKey" },
  { key: "referral", slug: "referral-terms", label: "Referral", icon: "redeem" },
  { key: "terms", slug: "terms", label: "Terms of Use", icon: "explore" },
];

const SLUGS = Object.fromEntries(
  LEGAL_SIDEBAR.map(({ key, slug }) => [key, slug]),
) as Record<LegalKey, string>;

export const LEGAL_ALIASES: Readonly<Record<string, LegalKey>> = {
  "content-policy": "content",
};

export function isLegalKey(value: string): value is LegalKey {
  return Object.hasOwn(SLUGS, value);
}

export function resolveLegalKey(segment: string): LegalKey | null {
  const bySlug = LEGAL_SIDEBAR.find(({ slug }) => slug === segment)?.key;
  if (bySlug) return bySlug;
  if (Object.hasOwn(LEGAL_ALIASES, segment)) return LEGAL_ALIASES[segment];
  return isLegalKey(segment) ? segment : null;
}

export const legalPath = (key: LegalKey) => `/${SLUGS[key]}`;
