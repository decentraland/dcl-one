import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";

import { fetchMemberProfiles } from "../catalyst/social/member-profiles";

import type { AuthIdentity } from "../auth/types";
import {
  fetchProfileAssetCount,
  fetchProfileAssets,
  fetchProfileCreations,
  fetchWornCollectibles,
  type AssetCategory,
  type CollectiblePage,
  type CreationsCategory,
  type OptionalAssetCategory,
} from "../catalyst/marketplace/profile-collectibles";
import { fetchFavoritePlaces, fetchProfilePlaces } from "../catalyst/places/profile-places";
import { fetchUserBadges } from "../catalyst/social/badges";
import { fetchPhoto, fetchUserPhotos } from "../catalyst/social/photos";
import { fetchMemberCommunities, fetchMyCommunities } from "../catalyst/social/profile-communities";
import { fetchReferralProgress } from "../catalyst/social/referrals";
import {
  fetchProfile,
  isEthAddress,
  mapProfile,
  normalizeAddress,
} from "../catalyst/social/profile";
import { fetchProfileFlags } from "./flags";

export const PROFILE_COLLECTIBLES_PAGE = 24;
export const PROFILE_PLACES_LIMIT = 100;

export const DEFAULT_CREATIONS_CATEGORY: CreationsCategory = "wearable";

export const PROFILE_STALE_MS = 30_000;

export const PROFILE_FLAGS_STALE_MS = 60_000;

export const profileKeys = {
  all: ["profile"] as const,
  profile: (address: string) => ["profile", "profile", normalizeAddress(address)] as const,
  creations: (address: string, category: CreationsCategory) =>
    ["profile", "creations", normalizeAddress(address), category] as const,
  assets: (address: string, category: AssetCategory | null) =>
    ["profile", "assets", normalizeAddress(address), category ?? "all"] as const,
  assetCount: (address: string, category: OptionalAssetCategory) =>
    ["profile", "asset-count", normalizeAddress(address), category] as const,
  wornCollectibles: (urns: readonly string[]) => ["profile", "worn-collectibles", [...urns]] as const,
  places: (address: string) => ["profile", "places", normalizeAddress(address)] as const,
  photos: (address: string) => ["profile", "photos", normalizeAddress(address)] as const,
  photo: (id: string) => ["profile", "photo", id] as const,
  badges: (address: string) => ["profile", "badges", normalizeAddress(address)] as const,
  placeOwners: (addresses: readonly string[]) =>
    ["profile", "place-owners", [...new Set(addresses.map(normalizeAddress))].sort()] as const,
  communities: (address: string) => ["profile", "communities", normalizeAddress(address)] as const,
  myCommunities: (account: string) =>
    ["private", normalizeAddress(account), "profile", "communities"] as const,
  myFavoritePlaces: (account: string) =>
    ["private", normalizeAddress(account), "profile", "favorite-places"] as const,
  myPhotos: (account: string) => ["private", normalizeAddress(account), "profile", "photos"] as const,
  myReferralProgress: (account: string) =>
    ["private", normalizeAddress(account), "profile", "referral-progress"] as const,
  flags: () => ["profile", "flags"] as const,
};

export function canReadProfile(address: string): boolean {
  return isEthAddress(normalizeAddress(address));
}

export const profileQuery = (address: string) =>
  queryOptions({
    queryKey: profileKeys.profile(address),
    staleTime: PROFILE_STALE_MS,
    queryFn: async ({ signal }) => {
      const avatar = await fetchProfile(address, { signal });
      return avatar ? mapProfile(avatar, address) : null;
    },
  });

/**
 * The next page starts after every row already requested. A page the catalogue sends empty ends the list, so an
 * overstated total cannot loop; a page whose rows all failed to parse does not.
 */
export function nextCollectiblesPage(last: CollectiblePage<unknown>, pages: readonly unknown[]): number | undefined {
  const requested = pages.length * PROFILE_COLLECTIBLES_PAGE;
  return last.received > 0 && requested < last.total ? requested : undefined;
}

export const creationsQuery = (address: string, category: CreationsCategory) =>
  infiniteQueryOptions({
    queryKey: profileKeys.creations(address, category),
    staleTime: PROFILE_STALE_MS,
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) =>
      fetchProfileCreations(
        normalizeAddress(address),
        { category, first: PROFILE_COLLECTIBLES_PAGE, skip: pageParam },
        { signal },
      ),
    getNextPageParam: nextCollectiblesPage,
  });

export const assetsQuery = (address: string, category: AssetCategory | null) =>
  infiniteQueryOptions({
    queryKey: profileKeys.assets(address, category),
    staleTime: PROFILE_STALE_MS,
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) =>
      fetchProfileAssets(
        normalizeAddress(address),
        { category: category ?? undefined, first: PROFILE_COLLECTIBLES_PAGE, skip: pageParam },
        { signal },
      ),
    getNextPageParam: nextCollectiblesPage,
  });

export const assetCountQuery = (address: string, category: OptionalAssetCategory) =>
  queryOptions({
    queryKey: profileKeys.assetCount(address, category),
    staleTime: PROFILE_STALE_MS,
    queryFn: ({ signal }) => fetchProfileAssetCount(normalizeAddress(address), category, { signal }),
  });

export const wornCollectiblesQuery = (urns: readonly string[]) => {
  const queryKey = profileKeys.wornCollectibles(urns);
  return queryOptions({
    queryKey,
    staleTime: PROFILE_STALE_MS,
    queryFn: ({ signal }) => fetchWornCollectibles(queryKey[2], { signal }),
  });
};

export const placesQuery = (address: string) =>
  queryOptions({
    queryKey: profileKeys.places(address),
    staleTime: PROFILE_STALE_MS,
    queryFn: ({ signal }) =>
      fetchProfilePlaces(normalizeAddress(address), { limit: PROFILE_PLACES_LIMIT }, { signal }),
  });

export function signsFor(identity: AuthIdentity | null | undefined, address: string): identity is AuthIdentity {
  return identity != null && normalizeAddress(identity.signer) === normalizeAddress(address);
}

/**
 * A wallet's snapshots, a page at a time. Signed by that wallet's own identity the list includes private snapshots;
 * otherwise it is the public list. Another wallet's identity is never sent.
 */
export const photosQuery = (address: string, identity: AuthIdentity | null = null) => {
  const owner = signsFor(identity, address) ? identity : undefined;
  return infiniteQueryOptions({
    queryKey: owner ? profileKeys.myPhotos(owner.signer) : profileKeys.photos(address),
    staleTime: PROFILE_STALE_MS,
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) =>
      fetchUserPhotos(
        normalizeAddress(address),
        { limit: PROFILE_COLLECTIBLES_PAGE, offset: pageParam },
        owner ? { signal, identity: owner } : { signal },
      ),
    getNextPageParam: nextCollectiblesPage,
  });
};

export const photoQuery = (id: string) =>
  queryOptions({
    queryKey: profileKeys.photo(id),
    staleTime: PROFILE_STALE_MS,
    queryFn: ({ signal }) => fetchPhoto(id, { signal }),
  });

export const badgesQuery = (address: string) =>
  queryOptions({
    queryKey: profileKeys.badges(address),
    staleTime: PROFILE_STALE_MS,
    queryFn: ({ signal }) => fetchUserBadges(normalizeAddress(address), { signal }),
  });

export const placeOwnersQuery = (addresses: readonly string[]) => {
  const queryKey = profileKeys.placeOwners(addresses);
  return queryOptions({
    queryKey,
    staleTime: PROFILE_STALE_MS,
    queryFn: ({ signal }) => fetchMemberProfiles([...queryKey[2]], { signal }),
  });
};

export const myFavoritePlacesQuery = (identity: AuthIdentity) =>
  queryOptions({
    queryKey: profileKeys.myFavoritePlaces(identity.signer),
    staleTime: PROFILE_STALE_MS,
    queryFn: ({ signal }) => fetchFavoritePlaces(identity, { limit: PROFILE_PLACES_LIMIT }, { signal }),
  });

/**
 * A wallet's communities. Signed by that wallet's own identity it includes private ones, with members count and privacy;
 * otherwise only the public, listed ones. The identity signs the request, is never cached, and another wallet's is never sent.
 */
export const communitiesQuery = (address: string, identity: AuthIdentity | null = null) => {
  const owner = signsFor(identity, address) ? identity : undefined;
  return queryOptions({
    queryKey: owner ? profileKeys.myCommunities(owner.signer) : profileKeys.communities(address),
    staleTime: PROFILE_STALE_MS,
    queryFn: ({ signal }) =>
      owner ? fetchMyCommunities(owner, { signal }) : fetchMemberCommunities(normalizeAddress(address), { signal }),
  });
};

export const referralProgressQuery = (identity: AuthIdentity) =>
  queryOptions({
    queryKey: profileKeys.myReferralProgress(identity.signer),
    staleTime: PROFILE_STALE_MS,
    queryFn: ({ signal }) => fetchReferralProgress(identity, { signal }),
  });

export const profileFlagsQuery = () =>
  queryOptions({
    queryKey: profileKeys.flags(),
    staleTime: PROFILE_FLAGS_STALE_MS,
    queryFn: ({ signal }) => fetchProfileFlags({ signal }),
  });
