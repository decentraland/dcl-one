import { useEffect, useRef } from "react";

import { ProfileCommunities, useProfileCopy } from "@dcl/one-ui";

import { track } from "@/core/lib/telemetry/track";
import { useAuth } from "@/data/lib/auth/index";
import { playUrl } from "@/data/lib/catalyst/bases";
import { shortAddress } from "@/data/lib/catalyst/format/address";
import type { ProfileVM } from "@/data/lib/catalyst/social/profile";

import { communityHref, thumbnailUrl } from "../social/community/view";
import { usePlaceOwners, useProfileCommunities } from "./hooks";

export type ProfileCommunitiesScreenProps = {
  profile: ProfileVM;
  own: boolean;
  sid: string;
};

export function ProfileCommunitiesScreen({ profile, own, sid }: ProfileCommunitiesScreenProps) {
  const { identity } = useAuth();
  const text = useProfileCopy();
  // The signed list is the owner's view only; a visitor's identity is never sent.
  const list = useProfileCommunities(profile.address, own ? identity : null);
  const failed = list.isError && !list.data;
  const communities = list.data?.communities;
  const owners = usePlaceOwners(
    communities?.flatMap(({ ownerAddress, ownerName }) => (ownerAddress && !ownerName ? [ownerAddress] : [])) ?? [],
  );

  const reported = useRef(false);
  useEffect(() => {
    if (!failed || reported.current) return;
    reported.current = true;
    track("profile_communities_load_failed", { address: profile.address }, { sid, story: "landings/profile" });
  }, [failed, profile.address, sid]);

  return (
    <ProfileCommunities
      own={own}
      failed={failed}
      total={list.data?.total}
      retry={() => void list.refetch()}
      exploreHref={playUrl()}
      communities={communities?.map((community) => {
        const address = community.ownerAddress;
        return {
          id: community.id,
          name: community.name,
          href: communityHref(community.id),
          ownerName: address ? community.ownerName || owners.data?.[address]?.name || shortAddress(address) : undefined,
          picture: thumbnailUrl(community),
          joined: own && community.role === "member",
          role: community.role === "member" ? undefined : text.communityRole[community.role],
          privacy: community.privacy ?? undefined,
          members: community.membersCount === null ? undefined : text.communityMembers(community.membersCount),
        };
      })}
    />
  );
}
