import { lazy, Suspense, useEffect, useRef, useState, type RefObject } from "react";

import {
  AvatarBody,
  EquippedItems,
  ProfileOverview,
  CollectiblesItem,
  CollectiblesPanel,
  type CollectiblesState,
  Button,
  profileCopy,
  useProfileCopy,
  type ProfileCopy,
} from "@dcl/one-ui";

import { playUrl } from "@/data/lib/catalyst/bases";
import type { ProfileBadge } from "@/data/lib/catalyst/social/badges";
import type { ProfileVM } from "@/data/lib/catalyst/social/profile";

import avatarStyles from "./ProfileAvatar.module.css";
import { CreationCard, itemCreator } from "./collectibles";
import { usePlaceOwners, useProfileBadges, useWornCollectibles } from "./hooks";

// The avatar draws in the Bevy avatar preview iframe through the Shop's stage, loaded only in the browser.
const AvatarStage = lazy(() => import("../shop/detail/components/AvatarStage"));

export type ProfileOverviewScreenProps = {
  profile: ProfileVM;
  /** Whether the wallet has a profile at all; badges are read only then. */
  hasProfile: boolean;
  own: boolean;
};

/** A fixed time zone keeps the server and browser renders the same; the language follows the site's. */
export function badgeItems(badges: readonly ProfileBadge[], copy: ProfileCopy = profileCopy.en) {
  const unlocked = new Intl.DateTimeFormat(copy.dateLocale, {
    year: "numeric",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
  return badges.map(({ unlockedAt, ...badge }) => ({
    ...badge,
    unlocked: unlockedAt === undefined ? undefined : copy.unlockedOn(unlocked.format(unlockedAt)),
  }));
}

/**
 * The collectibles the avatar wears, as the Shop's cards. A visitor gets each card's Buy or View in
 * Shop. An owner's cards offer View and open the token worn, as in My Assets, so they can sell it; an
 * item worn without a token id opens its catalogue page.
 */
function WornCollectibles({ profile, own }: { profile: ProfileVM; own: boolean }) {
  const urns = profile.wornCollectibles;
  const copy = useProfileCopy();
  const query = useWornCollectibles(urns);
  const items = query.data;
  const creators = usePlaceOwners(items?.flatMap(({ creator }) => creator ? [creator] : []) ?? []);
  const state: CollectiblesState =
    urns.length === 0
      ? { kind: "empty-note", message: copy.noEquippedItems }
      : items === undefined
        ? query.isError
          ? {
              kind: "error",
              message: copy.equippedUnavailable,
              action: (
                <Button variant="secondary" size="md" loading={query.isFetching} onClick={() => void query.refetch()}>
                  {copy.tryAgain}
                </Button>
              ),
            }
          : { kind: "loading", label: copy.loadingEquipped, cards: 4, showCount: false }
        : items.length === 0
          ? { kind: "empty-note", message: copy.noEquippedItems }
          : {
              kind: "list",
              count: copy.equippedCount(items.length),
              showCount: false,
              children: items.map((item) => (
                <CollectiblesItem key={item.id}>
                  <CreationCard
                    item={item}
                    creator={itemCreator(item.creator, creators.data)}
                    tokenId={own && item.urn ? profile.wornTokenIds[item.urn] : undefined}
                    actions={own ? "view" : true}
                  />
                </CollectiblesItem>
              )),
            };
  return (
    <EquippedItems>
      <CollectiblesPanel state={state} />
    </EquippedItems>
  );
}

/**
 * The preview's view of the aside's avatar: the size and place the body snapshot shows it at, turned by dragging only
 * (no zoom, pan or turning on its own), with no floor shadow, which the frame's edge would cut. `zoom` is calibrated for
 * Bevy; under the Unity fallback the same value travels in the mount URL and may frame the avatar differently. Unity's
 * frame is on another origin, so two things hold for Bevy only: the wheel and vertical swipes over the avatar scroll the
 * page (`lockRadius`, read by this site's preview page), and focus returns to the page after a drag (`decorative`).
 * The stage follows the Shop's rule, as on the Invite page: unlike the NAMEs hero and the menu portrait, Data Saver and
 * a slow connection do not keep the body picture here.
 */
const PROFILE_AVATAR_VIEW = {
  urns: [],
  disableBackground: true,
  disableLoader: true,
  hideControls: true,
  disableAutoRotate: true,
  lockRadius: true,
  panning: false,
  shadow: "off" as const,
  zoom: 22,
};

/** How near the viewport the avatar's box comes before its preview mounts. */
const NEAR_VIEWPORT = "120px";

/** Whether the element has come near the viewport; once it has, it stays so. True where nothing can tell. */
function useNearViewport(ref: RefObject<HTMLElement | null>): boolean {
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setNear(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setNear(true);
          io.disconnect();
        }
      },
      { rootMargin: NEAR_VIEWPORT },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [ref]);
  return near;
}

function ProfileAvatar({ profile }: { profile: ProfileVM }) {
  // The body snapshot stays until the preview has drawn, and for good when nothing can draw.
  const [drawn, setDrawn] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const near = useNearViewport(box);
  return (
    <AvatarBody
      imageUrl={profile.bodyUrl || undefined}
      name={profile.name}
      preview={{
        ready: drawn,
        content: (
          <div ref={box} className={avatarStyles.previewBox}>
            {near ? (
              <Suspense fallback={null}>
                <AvatarStage
                  options={{ ...PROFILE_AVATAR_VIEW, profile: profile.address }}
                  unityMode="marketplace"
                  hiddenUntilDrawn
                  decorative
                  onDrawnChange={setDrawn}
                />
              </Suspense>
            ) : null}
          </div>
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
  const copy = useProfileCopy();
  return (
    <ProfileOverview
      own={own}
      bio={profile.bio.trim()}
      info={profile.info}
      links={profile.links}
      badges={badgeItems(badges.data ?? [], copy)}
      badgesLoading={hasProfile && badges.isPending}
      badgesError={badges.isError && !badges.data}
      editHref={playUrl()}
      equipped={<WornCollectibles profile={profile} own={own} />}
    />
  );
}
