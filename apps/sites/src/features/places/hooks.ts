import { useMemo } from "react";
import { skipToken, useInfiniteQuery, useQueries, useQuery } from "@tanstack/react-query";

import type { AuthIdentity } from "@/data/lib/auth/types";
import type { Destination } from "@/data/lib/catalyst/places/destinations";
import {
  browsePlacesQuery,
  browsePageRows,
  favouritePlacesQuery,
  liveFeedQuery,
  myPlacesQuery,
  placeCreatorsQuery,
  placesKeys,
  PLACES_STALE_MS,
  selectLiveRail,
  type BrowseFilters,
  type ExploreSection,
} from "@/data/lib/catalyst/places/discover";

import { creatorBatches, type CreatorProfiles } from "./cards";

export function useBrowsePlaces(filters: BrowseFilters, enabled: boolean) {
  const query = useInfiniteQuery({ ...browsePlacesQuery(filters), enabled });
  const pageRows = useMemo(() => browsePageRows(query.data?.pages ?? [], filters), [query.data, filters.category, filters.search]);
  const rows = useMemo(() => pageRows.flat(), [pageRows]);
  return { ...query, rows, pageRows };
}

export function useLiveRail(enabled: boolean, minUsers: number) {
  const query = useQuery({ ...liveFeedQuery(), enabled });
  const rail = useMemo(() => selectLiveRail(query.data?.data ?? [], minUsers), [query.data, minUsers]);
  return { ...query, rail };
}

export function useMemberPlaces(section: ExploreSection, identity: AuthIdentity | null) {
  const options =
    identity && section === "favourites" ? favouritePlacesQuery(identity) : identity && section === "my" ? myPlacesQuery(identity) : null;
  const query = useQuery({
    queryKey: options?.queryKey ?? placesKeys.memberIdle(),
    queryFn: options?.queryFn ?? skipToken,
    staleTime: PLACES_STALE_MS,
  });
  const rows = useMemo(() => query.data?.data ?? [], [query.data]);
  return { ...query, rows };
}

export function usePlaceCreators(groups: readonly (readonly Destination[])[]): CreatorProfiles {
  const batches = useMemo(() => creatorBatches(groups), [groups]);
  return useQueries({
    queries: batches.map((addresses) => placeCreatorsQuery(addresses)),
    combine: (results) => Object.assign({}, ...results.map((result) => result.data ?? {})) as CreatorProfiles,
  });
}
