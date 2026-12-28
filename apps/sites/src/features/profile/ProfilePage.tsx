import { useEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";

import { useProfileCopy } from "@dcl/one-ui";

import type { StoryId } from "@/core/lib/telemetry/story-id";
import { track } from "@/core/lib/telemetry/track";
import { useAuth } from "@/data/lib/auth/index";
import { emptyProfile, normalizeAddress, type ProfileVM } from "@/data/lib/catalyst/social/profile";
import { canReadProfile } from "@/data/lib/profile/queries";

import { ProfileRouteError } from "./errors";
import { ProfileAssetsScreen } from "./ProfileAssetsScreen";
import { ProfileCommunitiesScreen } from "./ProfileCommunitiesScreen";
import { ProfileCreationsScreen } from "./ProfileCreationsScreen";
import { RenderMemberProfile } from "./profile-dialog";
import { ProfileShell } from "./ProfileShell";
import { ProfileOverviewScreen, ProfilePortrait } from "./ProfileOverviewScreen";
import { ProfilePhotosScreen } from "./ProfilePhotosScreen";
import { ProfilePlacesScreen } from "./ProfilePlacesScreen";
import { ProfileReferralsScreen } from "./ProfileReferralsScreen";
import { useProfileFlags, useRequiredProfile } from "./hooks";
import {
  isLegacyTabSegment,
  isOwnProfile,
  profileHref,
  profileTabs,
  readProfileTab,
  type ProfileTab,
} from "./tabs";

const STORY: StoryId = "landings/profile";

export type ProfilePageProps = {
  address: string;
  /** The URL's tab segment, unchecked; an unknown or hidden one goes back to Overview. */
  tabSegment: string | undefined;
  /** What the server decided from the wallet cookie, so the first render matches it. */
  ownOnServer: boolean | undefined;
  sid: string;
};

/** The signed-in wallet once the page has mounted; until then the server's reading of the cookie. */
function useOwnProfile(address: string, ownOnServer: boolean | undefined): boolean {
  const { isConnected, address: wallet } = useAuth();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  if (!mounted && ownOnServer !== undefined) return ownOnServer;
  return isConnected && isOwnProfile(address, wallet);
}

export function ProfilePage({ address: rawAddress, tabSegment, ownOnServer, sid }: ProfilePageProps) {
  const address = normalizeAddress(rawAddress);
  if (!canReadProfile(address)) throw new ProfileRouteError("not-found", rawAddress);

  const own = useOwnProfile(address, ownOnServer);
  // Referral Rewards follows its rollout flag. Until the flags have been read, a client navigation
  // straight to that tab keeps it, also while a failed read is made again or after every try failed:
  // only a flag read as off sends the page to Overview.
  const flags = useProfileFlags(own);
  const flagsUnread =
    own && !flags.isSuccess && readProfileTab(tabSegment, own, { referral: true }) === "referral-rewards";
  const referral = flags.data?.referral === true || flagsUnread;
  const tab = readProfileTab(tabSegment, own, { referral });
  const navigate = useNavigate();
  const legacySegment = isLegacyTabSegment(tabSegment);
  useEffect(() => {
    if (tab === null) navigate(profileHref(address), { replace: true });
    // An old tab id in the URL moves to the current one, as the server does on a document request.
    else if (legacySegment) navigate(profileHref(address, tab), { replace: true });
  }, [tab, legacySegment, address, navigate]);

  const query = useRequiredProfile(address);
  const profile = query.data ?? emptyProfile(address);
  useProfileViewed(sid, address, own, query.isSuccess ? (query.data ? "live" : "fallback") : null, profile);

  return (
    <ProfileDialogHost sid={sid}>
      <ProfileContent
        profile={profile}
        hasProfile={Boolean(query.data)}
        profileReady={query.data !== undefined}
        activeTab={tab ?? "overview"}
        own={own}
        referral={referral}
        sid={sid}
      />
    </ProfileDialogHost>
  );
}

export function ProfileDialogHost({ sid, children }: { sid: string; children: ReactNode }) {
  return (
    <RenderMemberProfile.Provider value={(profile, hasProfile, activeTab) => (
      <ProfileContent
        profile={profile}
        hasProfile={hasProfile}
        profileReady
        activeTab={activeTab}
        own={false}
        referral={false}
        sid={sid}
      />
    )}>
      {children}
    </RenderMemberProfile.Provider>
  );
}

function ProfileContent({
  profile, hasProfile, profileReady, activeTab, own, referral, sid,
}: {
  profile: ProfileVM;
  hasProfile: boolean;
  profileReady: boolean;
  activeTab: ProfileTab;
  own: boolean;
  referral: boolean;
  sid: string;
}) {
  const address = profile.address;
  const copy = useProfileCopy();
  const tabs = profileTabs(own, { referral }, copy.tabs).map(({ id, label, menuLabel }) => ({
    id,
    label,
    menuLabel,
    href: profileHref(address, id),
  }));
  const onTab = (next: string) => track("profile_tab_changed", { tab: next as ProfileTab }, { sid, story: STORY });

  // The same tab nodes must survive selection for the outgoing and incoming underlines to animate together.
  return (
    <ProfileShell
      profile={profile}
      own={own}
      tabs={tabs}
      active={activeTab}
      onTab={onTab}
      aside={activeTab === "overview" ? <ProfilePortrait profile={profile} hasProfile={hasProfile} /> : undefined}
    >
      {activeTab === "overview" && <ProfileOverviewScreen profile={profile} hasProfile={hasProfile} own={own} />}
      {activeTab === "creations" && <ProfileCreationsScreen profile={profile} own={own} />}
      {activeTab === "assets" && <ProfileAssetsScreen profile={profile} />}
      {activeTab === "photos" && <ProfilePhotosScreen profile={profile} own={own} />}
      {activeTab === "places" && <ProfilePlacesScreen profile={profile} profileReady={profileReady} own={own} sid={sid} />}
      {activeTab === "referral-rewards" && <ProfileReferralsScreen profile={profile} own={own} />}
      {activeTab === "communities" && <ProfileCommunitiesScreen profile={profile} own={own} sid={sid} />}
    </ProfileShell>
  );
}

function useProfileViewed(
  sid: string,
  address: string,
  own: boolean,
  source: "live" | "fallback" | null,
  profile: ProfileVM,
) {
  const last = useRef<string | null>(null);
  useEffect(() => {
    if (source === null) return;
    const key = `${address}|${source}|${own}`;
    if (last.current === key) return;
    last.current = key;
    track(
      "profile_viewed",
      { address, has_claimed_name: profile.hasClaimedName ?? false, source, own },
      { sid, story: STORY },
    );
  }, [sid, address, source, own, profile.hasClaimedName]);
}
