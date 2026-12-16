import { lazy, Suspense, useContext, useRef, useState, type RefObject } from "react";
import { useInfiniteQuery, useQueries } from "@tanstack/react-query";
import { Link, useRouteLoaderData } from "react-router";

import { Button, ProfileFriendsButton, ProfileFriendsDialog, Spinner } from "@dcl/one-ui";
import { getAvatarBackgroundColor, getDisplayName } from "@web-core/profile/avatarColor";

import type { AuthIdentity } from "@/data/lib/auth/types";
import { shortAddress } from "@/data/lib/catalyst/format/address";
import { emptyProfile } from "@/data/lib/catalyst/social/profile";
import { friendProfilesQuery, friendsListQuery } from "@/data/lib/friends/queries";

import { useProfile } from "./hooks";
import { ProfileDialogNavigation } from "./profile-dialog";
import { profileHref, type ProfileTab } from "./tabs";

const ProfileContent = lazy(() => import("./ProfilePage").then(({ ProfileContent }) => ({ default: ProfileContent })));

function FriendProfile({ address, showMutual }: {
  address: string;
  showMutual: (address: string, count: number) => void;
}) {
  const { data: profile, isPending, isError, refetch } = useProfile(address);
  const root = useRouteLoaderData("root") as { sid?: string } | undefined;
  const [tab, setTab] = useState<ProfileTab>("overview");
  if (isPending) return <Spinner label="Loading profile" />;
  if (isError && !profile) {
    return (
      <div role="alert">
        <p>This profile could not be loaded.</p>
        <Button onClick={() => void refetch()}>Try again</Button>
      </div>
    );
  }

  return (
    <Suspense fallback={<Spinner label="Loading profile" />}>
      <ProfileDialogNavigation.Provider value={{ showMutual, selectTab: setTab }}>
        <ProfileContent
          profile={profile ?? emptyProfile(address)}
          hasProfile={Boolean(profile)}
          profileReady
          own={false}
          referral={false}
          sid={root?.sid ?? ""}
          activeTab={tab}
        />
      </ProfileDialogNavigation.Provider>
    </Suspense>
  );
}

function ProfileFriendsList({
  identity,
  mutualOf: initialMutualOf,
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
  const [selected, setSelected] = useState<string | null>(null);
  const [mutual, setMutual] = useState<{ address: string; count: number } | null>(null);
  const mutualOf = mutual?.address ?? initialMutualOf;
  const list = useInfiniteQuery(friendsListQuery(identity, mutualOf));
  const addresses = [...new Set(list.data?.pages.flatMap((page) => page.addresses) ?? [])];
  const profilePages = useQueries({
    queries: list.data?.pages.map((page) => friendProfilesQuery(identity, page.addresses)) ?? [],
  });
  const profiles = Object.assign({}, ...profilePages.map((page) => page.data ?? {})) as NonNullable<
    (typeof profilePages)[number]["data"]
  >;
  const showMutual = (address: string, total: number) => {
    setMutual({ address, count: total });
    setSelected(null);
  };
  return (
    <ProfileFriendsDialog
      key={mutualOf}
      profileView={selected ? {
        title: profiles[selected]?.name || shortAddress(selected),
        content: <FriendProfile key={selected} address={selected} showMutual={showMutual} />,
        onBack: () => setSelected(null),
      } : undefined}
      mutual={Boolean(mutualOf)}
      total={list.data?.pages.at(-1)?.total ?? mutual?.count ?? count}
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
      onViewProfile={setSelected}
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
  const dialog = useContext(ProfileDialogNavigation);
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
          onOpen={() => dialog && mutualOf ? dialog.showMutual(mutualOf, count) : setOpenCount(count)}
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
