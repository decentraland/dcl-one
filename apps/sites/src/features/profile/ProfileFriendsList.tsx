import { useState } from "react";
import { useInfiniteQuery, useQueries } from "@tanstack/react-query";
import { Link } from "react-router";

import { ProfileFriendsButton, ProfileFriendsDialog } from "@dcl/one-ui";

import type { AuthIdentity } from "@/data/lib/auth/types";
import { shortAddress } from "@/data/lib/catalyst/format/address";
import { friendProfilesQuery, friendsListQuery } from "@/data/lib/friends/queries";

import { profileHref } from "./tabs";

function ProfileFriendsList({
  identity,
  mutualOf,
  close,
}: {
  identity: AuthIdentity;
  mutualOf?: string;
  close: () => void;
}) {
  const list = useInfiniteQuery(friendsListQuery(identity, mutualOf));
  const addresses = [...new Set(list.data?.pages.flatMap((page) => page.addresses) ?? [])];
  const profilePages = useQueries({
    queries: list.data?.pages.map((page) => friendProfilesQuery(identity, page.addresses)) ?? [],
  });
  const profiles = Object.assign({}, ...profilePages.map((page) => page.data ?? {})) as NonNullable<
    (typeof profilePages)[number]["data"]
  >;
  return (
    <ProfileFriendsDialog
      mutual={Boolean(mutualOf)}
      friends={
        list.data
          ? addresses.map((address) => ({
              key: address,
              href: profileHref(address),
              name: profiles[address]?.name || shortAddress(address),
              picture: profiles[address]?.picture ?? undefined,
            }))
          : undefined
      }
      pending={list.isPending}
      failed={list.isError && !list.data}
      showMore={list.hasNextPage}
      loadingMore={list.isFetchingNextPage}
      moreFailed={list.isFetchNextPageError}
      close={close}
      onRetry={() => void list.refetch()}
      onMore={() => void list.fetchNextPage()}
      linkComponent={Link}
    />
  );
}

export function ProfileFriendsAction({
  identity,
  count,
  mutualOf,
}: {
  identity: AuthIdentity;
  count: number;
  mutualOf?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <ProfileFriendsButton mutual={Boolean(mutualOf)} count={count} onOpen={() => setOpen(true)} />
      {open ? <ProfileFriendsList identity={identity} mutualOf={mutualOf} close={() => setOpen(false)} /> : null}
    </>
  );
}
