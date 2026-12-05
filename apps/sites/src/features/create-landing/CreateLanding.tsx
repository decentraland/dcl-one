import { useCallback } from "react";
import { Link } from "react-router";
import { useQuery } from "@tanstack/react-query";
import {
  CreateLandingView,
  type CreateLandingClick,
  type CreateLandingSection,
} from "@dcl/one-ui";

import type { HeroDownloads } from "@/data/lib/download/creator-hub.server";
import { trackLegacyClick, trackSectionViewed, useLegacyTrackScope } from "@/core/lib/telemetry/legacy-click";
import { latestPostsQuery } from "@/data/lib/create-landing/blog-posts";
import { liveScenesQuery, selectLiveScenes } from "@/data/lib/create-landing/live-scenes";
import HeroDownload from "./HeroDownload";

type CreateLandingProps = {
  downloads?: HeroDownloads | null;
  sid?: string;
  userId?: string;
};

export default function CreateLanding({ downloads = null, sid = "", userId = "" }: CreateLandingProps) {
  const { data: posts } = useQuery(latestPostsQuery());
  const { data: scenes } = useQuery(liveScenesQuery());
  const scope = useLegacyTrackScope();
  const onClick = useCallback(
    (click: CreateLandingClick) => trackLegacyClick(click, { sid, userId, scope }),
    [sid, userId, scope],
  );
  const onSectionViewed = useCallback(
    (section: CreateLandingSection) => trackSectionViewed(section, { sid, userId, scope }),
    [sid, userId, scope],
  );
  return (
    <CreateLandingView
      desktopDownload={<HeroDownload downloads={downloads} sid={sid} userId={userId} />}
      scenes={selectLiveScenes(scenes ?? [])}
      posts={posts ?? []}
      link={Link}
      onClick={onClick}
      onSectionViewed={onSectionViewed}
    />
  );
}
