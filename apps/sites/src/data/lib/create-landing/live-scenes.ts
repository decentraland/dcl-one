import { queryOptions } from "@tanstack/react-query";

import { getJSON } from "../catalyst/client";
import { HOT_SCENES_PATH, HotScene, hotSceneRows } from "../catalyst/places/hot-scenes";

export type { HotScene };

const MAX_SCENES = 6;

export function selectLiveScenes(scenes: readonly HotScene[]): HotScene[] {
  return scenes
    .filter((s) => !s.name.toLowerCase().includes("genesis plaza") && s.usersTotalCount > 0)
    .sort((a, b) => b.usersTotalCount - a.usersTotalCount)
    .slice(0, MAX_SCENES);
}

export async function fetchHotScenes(signal?: AbortSignal): Promise<HotScene[]> {
  return hotSceneRows(HotScene, await getJSON<unknown>(HOT_SCENES_PATH, { signal }));
}

export const liveScenesQuery = () =>
  queryOptions({
    queryKey: ["places", "hot-scenes"] as const,
    queryFn: ({ signal }) => fetchHotScenes(signal),
    staleTime: 60_000,
  });
