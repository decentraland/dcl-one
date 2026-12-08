import { dehydrate, QueryClient, type DehydratedState } from "@tanstack/react-query";
import { data, type RouterContextProvider } from "react-router";

import { QUERY_CLIENT_CONFIG } from "@/core/lib/query/defaults";
import { sidLoader } from "@/core/lib/telemetry/session";
import { CommunityNotFoundError } from "@/data/lib/catalyst/social/community-detail";
import { communityQuery, eventsQuery, membersQuery } from "@/data/lib/community/queries";
import { isRouteFatal, type CommunityErrorReason } from "@/features/social/community/errors";
import { thumbnailUrl } from "@/features/social/community/view";

import { OPTIONAL_READS_BUDGET_MS, withinBudget } from "./profile-loader.server";

export type CommunityLoaderData = {
  sid: string;
  id: string;
  now: number;
  title: string;
  description: string;
  ownerName: string | null;
  image: string | null;
  dehydratedState: DehydratedState;
};

export type CommunityErrorData = { reason: CommunityErrorReason };

/**
 * `/social/communities/:id`. The community is required: an unknown or malformed id is 404, a failing social API 503. A
 * public community's first page of members and events is optional (the browser reads them past the budget or on a
 * failure); a private community's are read signed in the browser.
 */
export async function communityLoader(
  request: Request,
  context: Readonly<RouterContextProvider>,
  params: { id?: string },
) {
  const id = params.id ?? "";
  const session = sidLoader(request, context);
  request.signal.throwIfAborted();
  const client = new QueryClient(QUERY_CLIENT_CONFIG);
  const cancel = () => void client.cancelQueries();
  request.signal.addEventListener("abort", cancel, { once: true });
  let title: string;
  let description: string;
  let ownerName: string | null;
  let image: string | null;
  try {
    const community = await client.fetchQuery(communityQuery(id));
    title = community.name;
    description = community.privacy === "private" ? "" : (community.description ?? "");
    ownerName = community.ownerName?.trim() || null;
    image = community.thumbnailUrl ? thumbnailUrl(community) : null;
    if (community.privacy === "public") {
      await withinBudget(
        Promise.all([client.prefetchInfiniteQuery(membersQuery(id)), client.prefetchInfiniteQuery(eventsQuery(id))]),
        OPTIONAL_READS_BUDGET_MS,
      );
    }
  } catch (error) {
    client.clear();
    if (error instanceof CommunityNotFoundError) {
      throw data({ reason: "not-found" } satisfies CommunityErrorData, { status: 404 });
    }
    // A social API failure is 503; anything else is a bug and stays a 500.
    if (!isRouteFatal(error)) throw error;
    throw data({ reason: "unavailable" } satisfies CommunityErrorData, { status: 503 });
  } finally {
    request.signal.removeEventListener("abort", cancel);
  }
  const dehydratedState = dehydrate(client);
  client.clear();
  return session.wrap({
    sid: session.sid,
    id,
    now: Date.now(),
    title,
    description,
    ownerName,
    image,
    dehydratedState,
  } satisfies CommunityLoaderData);
}
