import { useContext, useRef, useState, type RefObject } from "react";
import { useInfiniteQuery, useQueries, useQuery } from "@tanstack/react-query";
import { Link } from "react-router";

import { Button, ProfileFriendsButton, ProfileFriendsDialog, Spinner, useProfileCopy } from "@dcl/one-ui";
import { getAvatarBackgroundColor, getDisplayName } from "@web-core/profile/avatarColor";

import type { AuthIdentity } from "@/data/lib/auth/types";
import { shortAddress } from "@/data/lib/catalyst/format/address";
import type { MemberProfile } from "@/data/lib/catalyst/social/member-profiles";
import { emptyProfile } from "@/data/lib/catalyst/social/profile";
import { friendProfilesQuery, friendsListQuery } from "@/data/lib/friends/queries";

import { useProfile } from "./hooks";
import { ProfileDialogNavigation, RenderMemberProfile } from "./profile-dialog";
import { profileHref, type ProfileTab } from "./tabs";

function friendAvatar(address: string, profile?: MemberProfile) {
  return {
    key: address,
    name: profile?.name ?? "",
    picture: profile?.picture ?? undefined,
    nameColor: profile?.name
      ? getAvatarBackgroundColor(getDisplayName(profile.name, profile.claimed, address))
      : undefined,
  };
}

function friendInfo(address: string, profile?: MemberProfile) {
  const addressLabel = shortAddress(address);
  return {
    ...friendAvatar(address, profile),
    href: profileHref(address),
    name: profile?.name || addressLabel,
    addressLabel,
    verified: profile?.claimed === true,
  };
}

function FriendProfile({ address, showMutual }: {
  address: string;
  showMutual: (address: string, count: number) => void;
}) {
  const { data: profile, isPending, isError, refetch } = useProfile(address);
  const renderMember = useContext(RenderMemberProfile);
  const [tab, setTab] = useState<ProfileTab>("overview");
  const [mobileView, setMobileView] = useState<"menu" | "section">("menu");
  const copy = useProfileCopy();
  if (isPending) return <Spinner label={copy.friends.loadingProfile} />;
  if (isError && !profile) {
    return (
      <div role="alert">
        <p>{copy.friends.profileFailed}</p>
        <Button onClick={() => void refetch()}>{copy.tryAgain}</Button>
      </div>
    );
  }

  return (
    <ProfileDialogNavigation.Provider value={{
        showMutual,
        mobileView,
        showMenu: () => setMobileView("menu"),
        selectTab: (next) => {
          setTab(next);
          setMobileView("section");
        },
      }}>
      {renderMember?.(profile ?? emptyProfile(address), Boolean(profile), tab)}
    </ProfileDialogNavigation.Provider>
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
  const renderMember = useContext(RenderMemberProfile);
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
      friends={list.data ? addresses.map((address) => friendInfo(address, profiles[address])) : undefined}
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
      onViewProfile={renderMember ? setSelected : undefined}
      linkComponent={Link}
    />
  );
}

export function ProfileFriendsAction({
  identity,
  count,
  preview = [],
  mutualOf,
  fallbackFocusRef,
}: {
  identity: AuthIdentity;
  count?: number;
  preview?: string[];
  mutualOf?: string;
  fallbackFocusRef?: RefObject<HTMLButtonElement | null>;
}) {
  const dialog = useContext(ProfileDialogNavigation);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [openCount, setOpenCount] = useState<number | null>(null);
  const { data } = useQuery(friendProfilesQuery(identity, preview));
  // A changed batch can fail. Only reuse visible pictures from this signer.
  const signer = identity.signer;
  const [previous, setPrevious] = useState({ signer, data });
  if (previous.signer !== signer || (data && previous.data !== data)) setPrevious({ signer, data });
  const profiles = data ?? (previous.signer === signer ? previous.data : undefined);
  const showButton = count !== undefined && (!mutualOf || count > 0);

  return (
    <>
      {showButton ? (
        <ProfileFriendsButton
          mutual={Boolean(mutualOf)}
          avatars={preview.map((address) => friendAvatar(address, profiles?.[address]))}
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
