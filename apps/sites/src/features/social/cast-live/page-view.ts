import type { PageView } from "@/core/lib/telemetry/page-view";

export const CAST_STREAMER_TITLE = "Streaming on Decentraland Cast";
export const CAST_WATCHER_TITLE = "Watching on Decentraland Cast";

export type CastPageInfo = { placeName: string; location: string; isWorld: boolean };

export function castPageView(title: string, info: CastPageInfo | null): PageView {
  if (!info) return { name: title };
  return {
    name: info.placeName ? `${info.placeName} — ${title}` : title,
    properties: { placeName: info.placeName, location: info.location, isWorld: info.isWorld },
  };
}
