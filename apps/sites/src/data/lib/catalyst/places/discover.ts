import { infiniteQueryOptions, queryOptions, type DehydratedState } from "@tanstack/react-query";
import { z } from "zod";
import { REMOTE_FLAG, type RemoteFlag } from "@shop/discovery/lib/rolloutFlags";
import { postProfileFaces } from "@web-core/catalyst/memberProfiles";

import type { AuthIdentity } from "../../auth/types";
import { profileFaceUrl } from "../../auth/profile-face-url";
import { catalystBase } from "../client";
import { fetchDestinations, hiddenFromBrowse, type Destination, type DestinationPage, type DestinationParams } from "./destinations";

export const PLACES_STALE_MS = 30_000;
export const PLACE_CREATORS_STALE_MS = 5 * 60_000;

/** One destinations page feeds the grid; the endpoint caps `limit` at 100. */
export const BROWSE_LIMIT = 48;
export const LIVE_NOW_LIMIT = 4;
export const LIVE_FEED_LIMIT = 40;
export const MEMBER_LIMIT = 100;
/** places-api answers 400 to a search shorter than this, so a shorter one is not sent. */
export const MIN_SEARCH_LENGTH = 3;

export const DISCOVER_CATEGORIES = ["social", "music", "art", "game", "fashion", "education", "shop", "sports", "business"] as const;
export const FEATURED_CATEGORY = "featured";
export type DiscoverCategory = "all" | typeof FEATURED_CATEGORY | (typeof DISCOVER_CATEGORIES)[number];
export const CATEGORY_OPTIONS: readonly DiscoverCategory[] = ["all", FEATURED_CATEGORY, ...DISCOVER_CATEGORIES];

export type ExploreSection = "all" | "favourites" | "my";

export function parseCategory(raw: string | null | undefined): DiscoverCategory {
  const value = raw?.trim().toLowerCase();
  return CATEGORY_OPTIONS.find((option) => option === value) ?? "all";
}

export function parseSection(raw: string | null | undefined): ExploreSection {
  if (raw === "my") return "my";
  return raw === "favourites" || raw === "favorites" ? "favourites" : "all";
}

export function effectiveSearch(raw: string | null | undefined): string {
  const value = raw?.trim() ?? "";
  return value.length >= MIN_SEARCH_LENGTH ? value : "";
}

export type BrowseFilters = { category: DiscoverCategory; search: string };

function categoryParams(category: DiscoverCategory): Pick<DestinationParams, "categories" | "only_highlighted"> {
  if (category === "all") return {};
  if (category === FEATURED_CATEGORY) return { only_highlighted: true };
  return { categories: category };
}

type MemberList = "favourites" | "mine";
const memberKey = (account: string, list: MemberList): readonly ["private", string, "places", MemberList] =>
  ["private", account.toLowerCase(), "places", list] as const;

export const placesKeys = {
  all: ["places"] as const,
  browseFeed: ["places", "browse"] as const,
  browse: (filters: BrowseFilters) => ["places", "browse", filters.category, filters.search] as const,
  live: () => ["places", "live"] as const,
  memberIdle: () => ["places", "member-idle"] as const,
  creators: (addresses: readonly string[]) => ["places", "creators", ...addresses] as const,
  favourites: (account: string) => memberKey(account, "favourites"),
  mine: (account: string) => memberKey(account, "mine"),
  viewer: (account: string | undefined, id: string) => ["private", account?.toLowerCase() ?? null, "places", "viewer", id] as const,
};

/** The offset after `page`, or undefined once the feed is drained: a short page ends it even when `total` says otherwise. */
export function nextBrowseOffset(page: DestinationPage, offset: number, limit = BROWSE_LIMIT): number | undefined {
  const received = page.received ?? page.data.length;
  const next = offset + received;
  return received < limit || next >= page.total ? undefined : next;
}

export const browsePlacesQuery = (filters: BrowseFilters) =>
  infiniteQueryOptions({
    queryKey: placesKeys.browse(filters),
    staleTime: PLACES_STALE_MS,
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) =>
      fetchDestinations(
        { limit: BROWSE_LIMIT, offset: pageParam, search: filters.search || undefined, ...categoryParams(filters.category) },
        { signal },
      ),
    getNextPageParam: (last, _pages, offset) => nextBrowseOffset(last, offset),
  });

export const liveFeedQuery = () =>
  queryOptions({
    queryKey: placesKeys.live(),
    staleTime: PLACES_STALE_MS,
    queryFn: ({ signal }) => fetchDestinations({ limit: LIVE_FEED_LIMIT, offset: 0 }, { signal }),
  });

export const favouritePlacesQuery = (identity: AuthIdentity) =>
  queryOptions<DestinationPage>({
    queryKey: placesKeys.favourites(identity.signer),
    staleTime: PLACES_STALE_MS,
    queryFn: ({ signal }) => fetchDestinations({ only_favorites: true, limit: MEMBER_LIMIT }, { identity, signal }),
  });

export const myPlacesQuery = (identity: AuthIdentity) =>
  queryOptions<DestinationPage>({
    queryKey: placesKeys.mine(identity.signer),
    staleTime: PLACES_STALE_MS,
    queryFn: ({ signal }) =>
      fetchDestinations({ owner: identity.signer.toLowerCase(), limit: MEMBER_LIMIT, order_by: undefined }, { identity, signal }),
  });

export function liveMinUsers(variant: string | null | undefined): number {
  const raw = variant?.trim();
  return raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : 0;
}

export function liveMinUsersFrom(on: (flag: RemoteFlag) => boolean, variant: (flag: RemoteFlag) => string | null): number {
  const flag = REMOTE_FLAG.placesLiveMinUsers;
  return on(flag) ? liveMinUsers(variant(flag)) : 0;
}

export function selectLiveRail(rows: readonly Destination[], minUsers = 0): Destination[] {
  return rows
    .filter((place) => !hiddenFromBrowse(place) && (place.user_count ?? 0) >= minUsers)
    .sort((a, b) => (b.user_count ?? 0) - (a.user_count ?? 0))
    .slice(0, LIVE_NOW_LIMIT);
}

export function browsePageRows(pages: readonly DestinationPage[], filters: BrowseFilters): Destination[][] {
  const seen = new Set<string>();
  return pages.map((page) =>
    page.data.filter((place) => {
      if (seen.has(place.id) || (filters.category === "all" && !filters.search && hiddenFromBrowse(place))) return false;
      seen.add(place.id);
      return true;
    }),
  );
}

const ADDRESS = /^0x[0-9a-f]{40}$/;

export function placeCreatorAddress(place: Pick<Destination, "creator_address" | "owner">): string | undefined {
  for (const value of [place.creator_address, place.owner]) {
    const address = value?.trim().toLowerCase();
    if (address && ADDRESS.test(address)) return address;
  }
  return undefined;
}

export type PlaceCreatorProfile = { name: string; avatarUrl?: string; claimed?: boolean };

const ProfilesEnvelope = z.array(
  z
    .object({
      avatars: z.array(
        z
          .object({
            ethAddress: z.string(),
            name: z.string().optional(),
            hasClaimedName: z.boolean().optional(),
            avatar: z
              .object({ snapshots: z.object({ face256: z.string().optional() }).passthrough().optional() })
              .passthrough()
              .optional(),
          })
          .passthrough(),
      ),
    })
    .passthrough(),
);

export async function fetchPlaceCreators(addresses: readonly string[], signal?: AbortSignal): Promise<Record<string, PlaceCreatorProfile>> {
  if (!addresses.length) return {};
  const body = await postProfileFaces(async (path) => {
    const res = await fetch(`${catalystBase()}${path}`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ ids: addresses }),
      signal,
    });
    if (!res.ok) {
      // Release the connection before failing: an unread body keeps it busy.
      await res.body?.cancel().catch(() => undefined);
      throw Object.assign(new Error(`Profiles returned ${res.status}`), { status: res.status });
    }
    return (await res.json()) as unknown;
  });
  const out: Record<string, PlaceCreatorProfile> = {};
  for (const entry of ProfilesEnvelope.parse(body)) {
    const avatar = entry.avatars[0];
    if (!avatar) continue;
    const face = profileFaceUrl(avatar.avatar?.snapshots?.face256);
    out[avatar.ethAddress.toLowerCase()] = {
      name: avatar.name ?? "",
      ...(face ? { avatarUrl: face } : {}),
      ...(avatar.hasClaimedName ? { claimed: true } : {}),
    };
  }
  return out;
}

export const placeCreatorsQuery = (addresses: readonly string[]) => {
  const ids = [...new Set(addresses.map((address) => address.toLowerCase()))].sort();
  return queryOptions({
    queryKey: placesKeys.creators(ids),
    staleTime: PLACE_CREATORS_STALE_MS,
    queryFn: ({ signal }) => fetchPlaceCreators(ids, signal),
  });
};

export function placesFromDehydrated(state: DehydratedState | null | undefined): Destination[] {
  for (const query of state?.queries ?? []) {
    if (query.queryKey[0] !== "places" || query.queryKey[1] !== "browse") continue;
    const data = query.state.data as { pages?: DestinationPage[] } | undefined;
    return data?.pages?.[0]?.data ?? [];
  }
  return [];
}
