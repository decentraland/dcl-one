import { useEffect, useRef, useState, type RefObject } from "react";
import { useInfiniteQuery, useQueries } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";

import { ProfileFriendsButton, ProfileFriendsDialog } from "@dcl/one-ui";
import { getAvatarBackgroundColor, getDisplayName } from "@web-core/profile/avatarColor";

import type { AuthIdentity } from "@/data/lib/auth/types";
import { shortAddress } from "@/data/lib/catalyst/format/address";
import { friendProfilesQuery, friendsListQuery } from "@/data/lib/friends/queries";

import { profileHref } from "./tabs";

function ProfileFriendsList({
  identity,
  mutualOf,
  close,
  count,
  triggerRef,
  fallbackFocusRef,
}: {
  identity: AuthIdentity;
  mutualOf?: string;
  count: number;
  close: () => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
  fallbackFocusRef?: RefObject<HTMLButtonElement | null>;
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
      total={list.data?.pages.at(-1)?.total ?? count}
      friends={
        list.data
          ? addresses.map((address) => {
              const addressLabel = shortAddress(address);
              const profile = profiles[address];
              return {
                key: address,
                href: profileHref(address),
                name: profile?.name || addressLabel,
                addressLabel,
                picture: profile?.picture ?? undefined,
                // Colored as the member's own profile colors it, once their name is known.
                nameColor: profile?.name
                  ? getAvatarBackgroundColor(getDisplayName(profile.name, profile.claimed, address))
                  : undefined,
                verified: profile?.claimed === true,
              };
            })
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
      returnFocusRef={triggerRef}
      returnFocusFallbackRef={fallbackFocusRef}
      linkComponent={Link}
    />
  );
}

export function ProfileFriendsAction({
  identity,
  count,
  mutualOf,
  fallbackFocusRef,
}: {
  identity: AuthIdentity;
  count?: number;
  mutualOf?: string;
  fallbackFocusRef?: RefObject<HTMLButtonElement | null>;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [openCount, setOpenCount] = useState<number | null>(null);
  const showButton = count !== undefined && (!mutualOf || count > 0);

  return (
    <>
      {showButton ? (
        <ProfileFriendsButton
          mutual={Boolean(mutualOf)}
          count={count}
          triggerRef={triggerRef}
          onOpen={() => setOpenCount(count)}
        />
      ) : null}
      {openCount !== null ? (
        <ProfileFriendsList
          identity={identity}
          mutualOf={mutualOf}
          count={openCount}
          close={() => setOpenCount(null)}
          triggerRef={triggerRef}
          fallbackFocusRef={fallbackFocusRef}
        />
      ) : null}
    </>
  );
}

// The names of Figma's web-modal friends frame (19850:952), so the preview reads as the design does.
const PREVIEW_NAMES = [
  "PlayerName",
  "Alice Johnson",
  "Michael Smith",
  "Sarah Brown",
  "David Lee",
  "Emma Garcia",
  "James Wilson",
  "Olivia Martin",
  "Lucas Clark",
  "Mia Lewis",
];

/**
 * `?mock=friends` on a development build: the friends dialog over invented friends, open on load, for looking at it
 * without a signed-in wallet, on any profile. More pages come as the list scrolls, as the real one does.
 */
export function useFriendsPreview(): boolean {
  const [params] = useSearchParams();
  return import.meta.env.DEV && params.get("mock") === "friends";
}

export function ProfileFriendsPreview() {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  // Opened once on the client: the server renders the page without the dialog.
  useEffect(() => setOpen(true), []);
  const [shown, setShown] = useState(12);
  const total = 30;
  const friends = Array.from({ length: shown }, (_, i) => {
    const address = `0x${(i + 1).toString(16).padStart(4, "0")}${"a1b2c3d4".repeat(4)}${"0".repeat(4)}`;
    const name = `${PREVIEW_NAMES[i % PREVIEW_NAMES.length]}${i < PREVIEW_NAMES.length ? "" : i}`;
    const verified = i % 5 !== 4;
    return {
      key: address,
      href: profileHref(address),
      name,
      addressLabel: shortAddress(address),
      nameColor: getAvatarBackgroundColor(getDisplayName(name, verified, address)),
      verified,
    };
  });
  return (
    <>
      <ProfileFriendsButton count={total} triggerRef={triggerRef} onOpen={() => setOpen(true)} />
      {open ? (
        <ProfileFriendsDialog
          total={total}
          friends={friends}
          pending={false}
          failed={false}
          showMore={shown < total}
          loadingMore={false}
          moreFailed={false}
          close={() => setOpen(false)}
          onRetry={() => undefined}
          onMore={() => setShown((n) => Math.min(total, n + 12))}
          returnFocusRef={triggerRef}
          linkComponent={Link}
        />
      ) : null}
    </>
  );
}
