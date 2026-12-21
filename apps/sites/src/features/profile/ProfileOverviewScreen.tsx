import { useState } from "react";

import {
  AvatarBody,
  EquippedItems,
  ProfileOverview,
  CollectiblesItem,
  CollectiblesPanel,
  type CollectiblesState,
  Button,
} from "@dcl/one-ui";

import { playUrl } from "@/data/lib/catalyst/bases";
import type { ProfileBadge } from "@/data/lib/catalyst/social/badges";
import type { ProfileVM } from "@/data/lib/catalyst/social/profile";

import WearablePreview from "../wearable-preview/WearablePreview";

import { CreationCard } from "./collectibles";
import { useProfileBadges, useWornCollectibles } from "./hooks";

export type ProfileOverviewScreenProps = {
  profile: ProfileVM;
  /** Whether the wallet has a profile at all; badges are read only then. */
  hasProfile: boolean;
  own: boolean;
};

/** The site is in English; a fixed locale keeps the server and browser renders the same. */
const UNLOCKED = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });

export function badgeItems(badges: readonly ProfileBadge[]) {
  return badges.map(({ unlockedAt, ...badge }) => ({
    ...badge,
    unlocked: unlockedAt === undefined ? undefined : `Unlocked on ${UNLOCKED.format(unlockedAt)}`,
  }));
}

const NO_WORN_ITEMS = "No equipped items yet.";

/**
 * The collectibles the avatar wears, as the Shop's cards. A visitor gets each card's Buy or View in
 * Shop. An owner's cards offer View, as in My Assets.
 */
function WornCollectibles({ urns, own }: { urns: readonly string[]; own: boolean }) {
  const query = useWornCollectibles(urns);
  const items = query.data;
  const state: CollectiblesState =
    urns.length === 0
      ? { kind: "empty-note", message: NO_WORN_ITEMS }
      : items === undefined
        ? query.isError
          ? {
              kind: "error",
              message: "Equipped items are unavailable right now.",
              action: (
                <Button variant="secondary" size="md" loading={query.isFetching} onClick={() => void query.refetch()}>
                  Try again
                </Button>
              ),
            }
          : { kind: "loading", label: "Loading equipped items", cards: 4, showCount: false }
        : items.length === 0
          ? { kind: "empty-note", message: NO_WORN_ITEMS }
          : {
              kind: "list",
              count: items.length === 1 ? "1 equipped item" : `${items.length} equipped items`,
              showCount: false,
              children: items.map((item) => (
                <CollectiblesItem key={item.id}>
                  <CreationCard item={item} actions={own ? "view" : true} />
                </CollectiblesItem>
              )),
            };
  return (
    <EquippedItems>
      <CollectiblesPanel state={state} />
    </EquippedItems>
  );
}

function ProfileAvatar({ profile }: { profile: ProfileVM }) {
  const [ready, setReady] = useState(false);
  return (
    <AvatarBody
      imageUrl={profile.bodyUrl || undefined}
      name={profile.name}
      preview={{
        ready,
        content: (
          <WearablePreview
            profile={profile.address}
            controls="rotate"
            spin={false}
            pauseOffscreen
            onStatus={(status) => setReady(status === "ready")}
          />
        ),
      }}
    />
  );
}

export function ProfilePortrait({ profile, hasProfile }: Pick<ProfileOverviewScreenProps, "profile" | "hasProfile">) {
  return hasProfile ? (
    <ProfileAvatar key={profile.address} profile={profile} />
  ) : (
    <AvatarBody imageUrl={profile.bodyUrl || undefined} name={profile.name} />
  );
}

export function ProfileOverviewScreen({ profile, hasProfile, own }: ProfileOverviewScreenProps) {
  const badges = useProfileBadges(profile.address, hasProfile);
  return (
    <ProfileOverview
      own={own}
      bio={profile.bio.trim()}
      info={profile.info}
      links={profile.links}
      badges={badgeItems(badges.data ?? [])}
      badgesLoading={hasProfile && badges.isPending}
      badgesError={badges.isError && !badges.data}
      editHref={playUrl()}
      equipped={<WornCollectibles urns={profile.wornCollectibles} own={own} />}
    />
  );
}
