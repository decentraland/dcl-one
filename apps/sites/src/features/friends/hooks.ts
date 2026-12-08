import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type { AuthIdentity } from "@/data/lib/auth/types";
import { changeFriendship, setBlocked, type FriendshipAction } from "@/data/lib/friends/friends";
import {
  blockingQuery,
  FRIENDS_STALE_MS,
  friendsCountQuery,
  friendshipQuery,
  friendsKeys,
  invalidateFriendship,
  mutualFriendsCountQuery,
} from "@/data/lib/friends/queries";

export function useFriendship(identity: AuthIdentity | null, address: string) {
  return useQuery({
    queryKey: friendsKeys.friendship(identity?.signer ?? "", address),
    queryFn: identity ? friendshipQuery(identity, address).queryFn : skipToken,
    staleTime: FRIENDS_STALE_MS,
  });
}

export function useFriendsCount(identity: AuthIdentity | null) {
  return useQuery({
    queryKey: friendsKeys.count(identity?.signer ?? ""),
    queryFn: identity ? friendsCountQuery(identity).queryFn : skipToken,
    staleTime: FRIENDS_STALE_MS,
  });
}

export function useMutualFriendsCount(identity: AuthIdentity | null, address: string) {
  return useQuery({
    queryKey: friendsKeys.mutualCount(identity?.signer ?? "", address),
    queryFn: identity ? mutualFriendsCountQuery(identity, address).queryFn : skipToken,
    staleTime: FRIENDS_STALE_MS,
  });
}

export function useBlocking(identity: AuthIdentity | null) {
  return useQuery({
    queryKey: friendsKeys.blocking(identity?.signer ?? ""),
    queryFn: identity ? blockingQuery(identity).queryFn : skipToken,
    staleTime: FRIENDS_STALE_MS,
  });
}

export function useChangeFriendship(identity: AuthIdentity | null, address: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (action: FriendshipAction) => {
      if (!identity) throw new Error("sign in to change a friendship");
      return changeFriendship(identity, address, action);
    },
    // Also after a refusal: the other member may have acted first, so what the page shows is stale.
    onSettled: () => (identity ? invalidateFriendship(client, identity.signer, address) : undefined),
  });
}

export function useSetBlocked(identity: AuthIdentity | null, address: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (blocked: boolean) => {
      if (!identity) throw new Error("sign in to block a member");
      return setBlocked(identity, address, blocked);
    },
    onSettled: () => (identity ? invalidateFriendship(client, identity.signer, address) : undefined),
  });
}
