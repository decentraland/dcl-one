import { infiniteQueryOptions, queryOptions, skipToken, type QueryClient } from "@tanstack/react-query";

import type { AuthIdentity } from "../auth/types";
import {
  fetchCommunity,
  fetchCommunityEvents,
  fetchCommunityMembers,
  fetchJoinRequests,
  MEMBERS_PAGE_SIZE,
  EVENTS_PAGE_SIZE,
  type EventsPage,
  type MembersPage,
} from "../catalyst/social/community-detail";

export const COMMUNITY_STALE_MS = 30_000;

const account = (identity: AuthIdentity) => identity.signer.toLowerCase();

export const communityKeys = {
  detail: (id: string) => ["community", "detail", id] as const,
  members: (id: string) => ["community", "members", id] as const,
  events: (id: string) => ["community", "events", id] as const,
  viewer: (signer: string, id: string) => ["private", signer.toLowerCase(), "community", "detail", id] as const,
  viewerMembers: (signer: string, id: string) =>
    ["private", signer.toLowerCase(), "community", "members", id] as const,
  requests: (signer: string) => ["private", signer.toLowerCase(), "community", "requests"] as const,
  signedOut: (part: string, id: string) => ["community", "signed-out", part, id] as const,
};

export function invalidateAfterMembershipChange(
  client: QueryClient,
  signer: string,
  id: string,
  change: "join" | "request" | "cancel",
): Promise<unknown> {
  const keys: readonly (readonly string[])[] =
    change === "join"
      ? [
          communityKeys.viewer(signer, id),
          communityKeys.detail(id),
          communityKeys.members(id),
          communityKeys.viewerMembers(signer, id),
        ]
      : [communityKeys.viewer(signer, id), communityKeys.requests(signer)];
  return Promise.all(keys.map((queryKey) => client.invalidateQueries({ queryKey })));
}

export const communityQuery = (id: string) =>
  queryOptions({
    queryKey: communityKeys.detail(id),
    staleTime: COMMUNITY_STALE_MS,
    queryFn: ({ signal }) => fetchCommunity(id, { signal }),
  });

export const viewerCommunityQuery = (identity: AuthIdentity | null, id: string) =>
  queryOptions({
    queryKey: identity ? communityKeys.viewer(account(identity), id) : communityKeys.signedOut("viewer", id),
    staleTime: COMMUNITY_STALE_MS,
    queryFn: identity ? ({ signal }) => fetchCommunity(id, { identity, signal }) : skipToken,
  });

const nextOffset = (size: number) => (last: { hasMore: boolean }, pages: unknown[]) =>
  last.hasMore ? pages.length * size : undefined;

export const membersQuery = (id: string, identity?: AuthIdentity | null) =>
  infiniteQueryOptions({
    queryKey: identity ? communityKeys.viewerMembers(account(identity), id) : communityKeys.members(id),
    staleTime: COMMUNITY_STALE_MS,
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }): Promise<MembersPage> =>
      fetchCommunityMembers(id, pageParam, { identity, signal }),
    getNextPageParam: nextOffset(MEMBERS_PAGE_SIZE),
  });

export const eventsQuery = (id: string) =>
  infiniteQueryOptions({
    queryKey: communityKeys.events(id),
    staleTime: COMMUNITY_STALE_MS,
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }): Promise<EventsPage> => fetchCommunityEvents(id, pageParam, { signal }),
    getNextPageParam: (last: EventsPage, pages: EventsPage[]) => {
      // Rows the API sent, valid or not: a page whose rows all failed validation still moves the offset on.
      const loaded = pages.reduce((sum, page) => sum + page.received, 0);
      return last.received > 0 && loaded < last.total ? pages.length * EVENTS_PAGE_SIZE : undefined;
    },
  });

export const joinRequestsQuery = (identity: AuthIdentity | null) =>
  queryOptions({
    queryKey: identity ? communityKeys.requests(account(identity)) : communityKeys.signedOut("requests", ""),
    staleTime: COMMUNITY_STALE_MS,
    queryFn: identity ? ({ signal }) => fetchJoinRequests(identity, { signal }) : skipToken,
  });
