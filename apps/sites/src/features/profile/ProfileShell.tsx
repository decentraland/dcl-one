import { useContext, useEffect, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router";

import SitesLayout from "../components/chrome/SitesLayout";

import {
  Button,
  CloseButton,
  GeneralColorPalette,
  GeneralFavoritesFilled,
  GeneralGallery,
  GeneralSecondaryBarMyPlaces,
  GeneralSecondaryBarWearables,
  GeneralUser,
  MenusCommunity,
  ProfileFrame,
  ProfileHeader,
  ProfileMenuAction,
  type ProfileShellTab,
  type TabsLinkProps,
} from "@dcl/one-ui";

import { SHOP_BASE } from "@/core/lib/shop/redirects";
import { useAuth } from "@/data/lib/auth/index";
import { shortAddress } from "@/data/lib/catalyst/format/address";
import type { ProfileVM } from "@/data/lib/catalyst/social/profile";

import { ProfileDialogNavigation } from "./profile-dialog";
import { profileHref, readProfileTab, type ProfileTab } from "./tabs";
import { ProfileMemberActions } from "./ProfileMemberActions";
import { ProfileFriendsCount, ProfileInviteFriends } from "./ProfileOwnerActions";

/**
 * A NAME is bought in the Shop's NAMEs page (the canonical path, not `/shop/items?category=names`);
 * worlds are managed in the Creator Hub desktop app.
 */
export const GET_A_NAME_HREF = `${SHOP_BASE}/names`;
export const MANAGE_WORLD_HREF = "/download/creator-hub";

export type { ProfileShellTab };

/** On a phone, the page's root is the menu and this fragment opens Overview from it. */
export const OVERVIEW_SECTION_HASH = "#overview";

const MENU_ICON = { size: 20 } as const;
const MENU_ICONS: Record<ProfileTab, ReactNode> = {
  overview: <GeneralUser {...MENU_ICON} />,
  creations: <GeneralColorPalette {...MENU_ICON} />,
  assets: <GeneralSecondaryBarWearables {...MENU_ICON} />,
  communities: <MenusCommunity {...MENU_ICON} />,
  places: <GeneralSecondaryBarMyPlaces {...MENU_ICON} />,
  photos: <GeneralGallery {...MENU_ICON} />,
  "referral-rewards": <GeneralFavoritesFilled {...MENU_ICON} />,
};

/** Loads the next tab's code on hover or focus, as the app's other in-app links do. */
function TabLink({ href, ...props }: TabsLinkProps) {
  return <Link to={href} prefetch="intent" {...props} />;
}

function DialogTabLink(props: TabsLinkProps) {
  return <a {...props} />;
}

type ProfileShellProps = {
  profile: ProfileVM;
  own: boolean;
  tabs: ProfileShellTab[];
  active: string;
  onTab: (id: string) => void;
  /** The avatar column; only Overview has one. */
  aside?: ReactNode;
  children: ReactNode;
};

/**
 * The profile site's frame every ported tab shares: Sites chrome, header with the owner's call to
 * action or another member's friendship, block and share actions, tab bar.
 */
export function ProfileShell({ profile, own, tabs, active, onTab, aside, children }: ProfileShellProps) {
  const { identity, disconnect } = useAuth();
  const dialog = useContext(ProfileDialogNavigation);
  const location = useLocation();
  const navigate = useNavigate();
  const menuHref = profileHref(profile.address);
  // The server never sees the fragment, so the first render matches it and the fragment counts once mounted.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  // Any section's URL opens that section; Overview shares the menu's URL, so its fragment tells them apart.
  const mobileView = dialog
    ? dialog.mobileView
    : active !== "overview" || (mounted && location.hash === OVERVIEW_SECTION_HASH)
      ? "section"
      : "menu";
  /** Back to where the visitor came from; a profile opened directly leaves to the home page. */
  const leave = () => {
    if ((window.history.state as { idx?: number } | null)?.idx) navigate(-1);
    else navigate("/");
  };
  const actions = own ? (
    <>
      {profile.hasClaimedName ? (
        <Button href={MANAGE_WORLD_HREF} size="md">
          Manage World
        </Button>
      ) : (
        <Button href={GET_A_NAME_HREF} size="md">
          Get a Unique Name
        </Button>
      )}
      <ProfileFriendsCount address={profile.address} />
      <ProfileInviteFriends profile={profile} />
    </>
  ) : (
    // Keyed by address: another profile starts with no result of the last one's actions.
    <ProfileMemberActions
      key={`${identity?.signer ?? ""}:${profile.address}`}
      address={profile.address}
      name={profile.name}
    />
  );

  const frame = (
    <ProfileFrame
      key={profile.address}
      tabs={tabs}
      active={active}
      inDialog={Boolean(dialog)}
      onTab={(id) => {
        if (dialog) dialog.selectTab(readProfileTab(id, false) ?? "overview");
        else onTab(id);
      }}
      linkComponent={dialog ? DialogTabLink : TabLink}
      mobile={{
        view: mobileView,
        items: tabs.map((tab) => ({
          ...tab,
          href: tab.id === "overview" && !dialog ? `${tab.href}${OVERVIEW_SECTION_HASH}` : tab.href,
          icon: MENU_ICONS[tab.id as ProfileTab],
        })),
        title: tabs.find((tab) => tab.id === active)?.label ?? "",
        menuHref,
        onMenu: () => dialog?.showMenu(),
        lead: own || dialog ? undefined : <ProfileMenuAction label="Back" onClick={leave} />,
        footer: own ? <ProfileMenuAction label="Logout" icon="logout" divided onClick={() => void disconnect()} /> : undefined,
      }}
      aside={aside}
      header={
        <ProfileHeader
          address={profile.address}
          addressLabel={shortAddress(profile.address)}
          name={profile.name}
          nameColor={profile.nameColor}
          hasClaimedName={profile.hasClaimedName}
          avatarUrl={profile.avatarUrl || undefined}
          actions={actions}
          close={own || dialog ? undefined : <CloseButton variant="filled" appearance="cover" aria-label="Close profile" onClick={leave} />}
        />
      }
    >
      {children}
    </ProfileFrame>
  );
  return dialog ? frame : <SitesLayout active="play">{frame}</SitesLayout>;
}
