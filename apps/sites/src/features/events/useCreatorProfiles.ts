import { useQueries } from "@tanstack/react-query";
import { useMemo } from "react";

import {
  creatorBatches,
  creatorProfilesQuery,
  type CreatorProfiles,
} from "@/data/lib/catalyst/social/creator-profiles";

export function useCreatorProfiles(groups: readonly (readonly (string | null | undefined)[])[]): CreatorProfiles {
  const batches = useMemo(() => creatorBatches(groups), [groups]);
  return useQueries({
    queries: batches.map((addresses) => creatorProfilesQuery(addresses)),
    combine: (results) => Object.assign({}, ...results.map((result) => result.data ?? {})) as CreatorProfiles,
  });
}
