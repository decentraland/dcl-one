import { useContext, type ReactNode } from "react";
import { Link } from "react-router";

import SitesLayout from "../components/chrome/SitesLayout";

import { ProfileFrame, type ProfileShellTab, ProfileHeader, Button, type TabsLinkProps } from "@dcl/one-ui";


import { SHOP_BASE } from "@/core/lib/shop/redirects";
import { useAuth } from "@/data/lib/auth/index";
import { shortAddress } from "@/data/lib/catalyst/format/address";
import type { ProfileVM } from "@/data/lib/catalyst/social/profile";

import { ProfileDialogNavigation } from "./profile-dialog";
import { readProfileTab } from "./tabs";
import { ProfileMemberActions } from "./ProfileMemberActions";
import { ProfileFriendsCount, ProfileInviteFriends } from "./ProfileOwnerActions";

/**
 * A NAME is bought in the Shop's NAMEs page (the canonical path, not `/shop/items?category=names`);
 * worlds are managed in the Creator Hub desktop app.
 */
export const GET_A_NAME_HREF = `${SHOP_BASE}/names`;
export const MANAGE_WORLD_HREF = "/download/creator-hub";

export type { ProfileShellTab };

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
  const { identity } = useAuth();
  const dialog = useContext(ProfileDialogNavigation);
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
        />
      }
    >
      {children}
    </ProfileFrame>
  );
  return dialog ? frame : <SitesLayout active="play">{frame}</SitesLayout>;
}
