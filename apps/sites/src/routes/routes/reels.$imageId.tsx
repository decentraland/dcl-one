import { profileCopy } from "@dcl/one-ui";
import { ReelScreen } from "@/pages/reels/ReelScreen";

import { REELS_TITLE } from "../lib/reels-route";
import { loadReel, reelHeaders } from "../lib/reels-loader.server";
import { photoLabel, reelHref } from "@/features/photos/photo-view";

import { absoluteImage, absoluteUrl, oneLine, publicBase, socialMeta } from "../lib/social-meta";
import type { Route } from "./+types/reels.$imageId";

export { ReelErrorBoundary as ErrorBoundary } from "../lib/reels-route";

export function loader({ params, request }: Route.LoaderArgs) {
  return loadReel(params.imageId, request.signal);
}

export function headers({ loaderHeaders }: Pick<Route.HeadersArgs, "loaderHeaders">) {
  const headers = new Headers(loaderHeaders);
  headers.set("Cache-Control", reelHeaders["Cache-Control"]);
  return headers;
}

export function meta({
  loaderData: photo,
  matches,
}: Pick<Route.MetaArgs, "loaderData"> & { matches: Parameters<typeof publicBase>[0] }) {
  if (!photo?.isPublic) return [{ title: REELS_TITLE }, { name: "robots", content: "noindex" }];
  const base = publicBase(matches);
  const author = oneLine(photo.author.name);
  return socialMeta({
    title: `${photoLabel(photo, profileCopy.en.photos)} | ${REELS_TITLE}`,
    description: author ? `A photo taken by ${author} in Decentraland.` : "A photo taken in Decentraland.",
    image: absoluteImage(base, photo.thumbnailUrl),
    url: absoluteUrl(base, reelHref(photo.id)),
  });
}

export default function ReelsDetail({ loaderData, matches }: Route.ComponentProps) {
  return <ReelScreen key={loaderData.id} photo={loaderData} origin={publicBase(matches)} />;
}
