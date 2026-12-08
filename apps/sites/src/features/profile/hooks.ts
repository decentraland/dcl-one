import { useCallback } from "react";

import { hashKey, skipToken, useInfiniteQuery, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";

import type { AuthIdentity } from "@/data/lib/auth/types";
import {
  OPTIONAL_ASSET_CATEGORIES,
  type AssetCategory,
  type CreationsCategory,
} from "@/data/lib/catalyst/marketplace/profile-collectibles";
import {
  assetCountQuery,
  assetsQuery,
  canReadProfile,
  badgesQuery,
  communitiesQuery,
  creationsQuery,
  myFavoritePlacesQuery,
  photoQuery,
  photosQuery,
  placeOwnersQuery,
  placesQuery,
  PROFILE_STALE_MS,
  profileFlagsQuery,
  profileKeys,
  profileQuery,
  referralProgressQuery,
  signsFor,
  wornCollectiblesQuery,
} from "@/data/lib/profile/queries";

export function useProfile(address: string) {
  return useQuery({ ...profileQuery(address), enabled: canReadProfile(address) });
}

export function useRequiredProfile(address: string) {
  return useQuery({
    ...profileQuery(address),
    enabled: canReadProfile(address),
    throwOnError: (_error, query) => query.state.data === undefined,
  });
}

export function useProfileCreations(address: string, category: CreationsCategory) {
  return useInfiniteQuery({ ...creationsQuery(address, category), enabled: canReadProfile(address) });
}

export function useProfileAssets(address: string, category: AssetCategory | null) {
  return useInfiniteQuery({ ...assetsQuery(address, category), enabled: canReadProfile(address) });
}

export function useProfileAssetCategories(address: string) {
  const enabled = canReadProfile(address);
  const counts = useQueries({
    queries: OPTIONAL_ASSET_CATEGORIES.map((category) => ({ ...assetCountQuery(address, category), enabled })),
  });
  return OPTIONAL_ASSET_CATEGORIES.filter((_, index) => {
    const { data, isError } = counts[index];
    return data === undefined ? isError : data > 0;
  });
}

export function useWornCollectibles(urns: readonly string[]) {
  return useQuery({ ...wornCollectiblesQuery(urns), enabled: urns.length > 0 });
}

export function useProfilePlaces(address: string) {
  return useQuery({ ...placesQuery(address), enabled: canReadProfile(address) });
}

export function useMyFavoritePlaces(identity: AuthIdentity | null, enabled: boolean) {
  return useQuery({
    queryKey: profileKeys.myFavoritePlaces(identity?.signer ?? ""),
    queryFn: identity && enabled ? myFavoritePlacesQuery(identity).queryFn : skipToken,
    staleTime: PROFILE_STALE_MS,
  });
}

export function usePlaceOwners(addresses: readonly string[]) {
  return useQuery({ ...placeOwnersQuery(addresses), enabled: addresses.length > 0 });
}

export function useProfileBadges(address: string, hasProfile: boolean) {
  return useQuery({ ...badgesQuery(address), enabled: hasProfile && canReadProfile(address) });
}

/**
 * A profile's snapshots, a page at a time: the owner's signed list (private rows included), else the public list. The public list stays on
 * screen while the signed one loads, so a signed-out page never keeps private rows.
 */
export function useProfilePhotos(address: string, identity: AuthIdentity | null) {
  const signed = signsFor(identity, address);
  const publicKey = profileKeys.photos(address);
  return useInfiniteQuery({
    ...photosQuery(address, identity),
    enabled: canReadProfile(address),
    placeholderData: (previous, previousQuery) =>
      signed && previousQuery && hashKey(previousQuery.queryKey) === hashKey(publicKey) ? previous : undefined,
  });
}

export function useProfilePhoto(id: string | null) {
  const options = photoQuery(id ?? "");
  return useQuery({ ...options, queryFn: id === null ? skipToken : options.queryFn });
}

export function useProfileCommunities(address: string, identity: AuthIdentity | null) {
  const signed = signsFor(identity, address);
  const publicKey = profileKeys.communities(address);
  return useQuery({
    ...communitiesQuery(address, identity),
    enabled: canReadProfile(address),
    placeholderData: (previous, previousQuery) =>
      signed && previousQuery && hashKey(previousQuery.queryKey) === hashKey(publicKey) ? previous : undefined,
    // A failed read is reported once; returning to the tab does not retry it on every focus.
    refetchOnWindowFocus: false,
  });
}

export const PROFILE_FLAGS_RETRIES = 3;

/**
 * The rollout flags of the member's own profile; nothing is requested for another member's. A failed read is retried, since an unknown flag keeps its tab.
 */
export function useProfileFlags(enabled: boolean) {
  return useQuery({ ...profileFlagsQuery(), enabled, retry: PROFILE_FLAGS_RETRIES });
}

export function useReferralProgress(address: string, identity: AuthIdentity | null) {
  const owner = signsFor(identity, address) ? identity : null;
  return useQuery({
    queryKey: profileKeys.myReferralProgress(owner?.signer ?? ""),
    queryFn: owner ? referralProgressQuery(owner).queryFn : skipToken,
    staleTime: PROFILE_STALE_MS,
    // The read marks the count as seen, so it is not repeated on every window focus.
    refetchOnWindowFocus: false,
  });
}

export function useReferralTiersSeen(address: string, identity: AuthIdentity | null) {
  const client = useQueryClient();
  const owner = signsFor(identity, address) ? identity : null;
  return useCallback(() => {
    if (owner === null) return;
    const { queryKey } = referralProgressQuery(owner);
    const progress = client.getQueryData(queryKey);
    if (!progress || progress.viewed >= progress.accepted) return;
    client.setQueryData(
      queryKey,
      { ...progress, viewed: progress.accepted },
      { updatedAt: client.getQueryState(queryKey)?.dataUpdatedAt },
    );
  }, [client, owner]);
}
