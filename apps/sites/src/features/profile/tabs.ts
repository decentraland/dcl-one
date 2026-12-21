import { profileCopy, type ProfileTabCopy } from "@dcl/one-ui";

import { normalizeAddress } from "@/data/lib/catalyst/social/profile";

export type ProfileTab =
  | "overview"
  | "creations"
  | "assets"
  | "communities"
  | "places"
  | "photos"
  | "referral-rewards";

/** `menuLabel` names the row of the phone menu when Figma's phone frames name the section differently. */
type TabEntry = { id: ProfileTab; label: string; menuLabel?: string };
type TabName = keyof ProfileTabCopy;
type TabSpec = { id: ProfileTab; label: TabName; menuLabel?: TabName };

/** Another member's profile, in the order the tab bar shows it. */
const MEMBER_TABS: readonly TabSpec[] = [
  { id: "overview", label: "overview" },
  { id: "creations", label: "creations" },
  { id: "communities", label: "communities" },
  { id: "places", label: "places" },
  { id: "photos", label: "photos" },
];

/** The signed-in member's own profile: the full screen frames' tab names, the phone frames' menu rows. */
const OWN_TABS: readonly TabSpec[] = [
  { id: "overview", label: "overview" },
  { id: "assets", label: "assets" },
  { id: "communities", label: "communities", menuLabel: "myCommunities" },
  { id: "places", label: "places", menuLabel: "myPlaces" },
  { id: "photos", label: "photos" },
  { id: "referral-rewards", label: "referralRewards" },
];

/** What decides a tab beyond whose profile it is: Referral Rewards is shown only while its rollout flag is on. */
export type ProfileTabOptions = { referral?: boolean };

/** The tabs this viewer gets, named in `names` (the site language's tab names; English by default). */
export function profileTabs(
  own: boolean,
  { referral = false }: ProfileTabOptions = {},
  names: ProfileTabCopy = profileCopy.en.tabs,
): readonly TabEntry[] {
  const specs = !own ? MEMBER_TABS : referral ? OWN_TABS : OWN_TABS.filter((tab) => tab.id !== "referral-rewards");
  return specs.map(({ id, label, menuLabel }) => ({
    id,
    label: names[label],
    ...(menuLabel ? { menuLabel: names[menuLabel] } : {}),
  }));
}

/** Tab ids of the profile site's old links, and the tab each one is now. */
const LEGACY_TAB_IDS: Readonly<Record<string, ProfileTab>> = { referral: "referral-rewards" };

function tabSegment(segment: string | undefined): string {
  return (segment ?? "").trim().toLowerCase();
}

/** Whether a URL segment is an old tab id, so the URL moves to the current one. */
export function isLegacyTabSegment(segment: string | undefined): boolean {
  return Object.hasOwn(LEGACY_TAB_IDS, tabSegment(segment));
}

/** The tab a URL segment names for this viewer, or `null` when this profile does not show it. */
export function readProfileTab(
  segment: string | undefined,
  own: boolean,
  options: ProfileTabOptions = {},
): ProfileTab | null {
  const raw = tabSegment(segment);
  if (raw === "") return "overview";
  const id = Object.hasOwn(LEGACY_TAB_IDS, raw) ? LEGACY_TAB_IDS[raw] : raw;
  return profileTabs(own, options).some((tab) => tab.id === id) ? (id as ProfileTab) : null;
}

/** Overview lives at the profile's root; every other tab is a path segment. */
export function profileHref(address: string, tab: ProfileTab = "overview"): string {
  const base = `/profile/${encodeURIComponent(normalizeAddress(address))}`;
  return tab === "overview" ? base : `${base}/${tab}`;
}

/** The link a profile is shared by: its canonical page on this site. */
export function profileShareUrl(address: string): string {
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  return `${origin}${profileHref(address)}`;
}

/** Whether the signed-in wallet is the profile's own address. */
export function isOwnProfile(address: string, wallet: string | null | undefined): boolean {
  const me = normalizeAddress(wallet);
  return me !== "" && me === normalizeAddress(address);
}
