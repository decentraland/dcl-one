import { useState, type MouseEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useRouteLoaderData } from "react-router";

import {
  OWNER_EMPTY_TITLE,
  PlacesOwnerEmpty,
  ProfilePlaces,
  type PlacesPanelState,
  EmptyState,
  GeneralFavorites,
  Button,
  JumpInCTA,
  PlaceDetail,
  type PlaceCardCreator,
} from "@dcl/one-ui";
import { isPlaceholderThumbnail } from "@web-core/place-view";

import { track } from "@/core/lib/telemetry/track";
import { useAuth } from "@/data/lib/auth/index";
import { shortAddress } from "@/data/lib/catalyst/format/address";
import { sceneTravelHref } from "@/data/lib/catalyst/places/world-scenes";
import { placeHref } from "@/data/lib/catalyst/places/place-path";
import { placeLocation, type ProfilePlace } from "@/data/lib/catalyst/places/profile-places";
import { normalizeAddress, type ProfileVM } from "@/data/lib/catalyst/social/profile";
import { worldScenesQuery } from "@/data/lib/catalyst/places/discover";
import { usePlaceScenes } from "../places/usePlaceScenes";
import { usePlaceDetailCreator } from "../explorer/place-detail-profiles";
import { usePlaceDetailViewer } from "../places/usePlaceViewer";
import { openSignIn } from "../components/auth/signin-store";

import { useMyFavoritePlaces, usePlaceOwners, useProfilePlaces } from "./hooks";
import { GET_A_NAME_HREF, MANAGE_WORLD_HREF } from "./ProfileShell";
import { profileHref } from "./tabs";

/** Where "Explore places" sends a member with no saved place: the Places browse. */
export const EXPLORE_PLACES_HREF = "/places";

type PlacesView = "places" | "favorites";

export type ProfilePlacesScreenProps = {
  profile: ProfileVM;
  /** Whether the profile read has settled; until then the owner's NAME is unknown. */
  profileReady: boolean;
  own: boolean;
  sid: string;
};

function ProfilePlaceDialog({ place, href, sid, playBase, close }: { place: ProfilePlace; href: string; sid: string; playBase?: string; close: () => void }) {
  const { identity, isConnected } = useAuth();
  const viewer = usePlaceDetailViewer(isConnected ? identity : null, place.id);
  const creator = usePlaceDetailCreator({ title: place.title, contact_name: place.contactName ?? null, owner: place.owner ?? null });
  const navigate = useNavigate();
  const world = place.world ? place.worldName : undefined;
  const { data } = useQuery(worldScenesQuery(world));
  const location = placeLocation(place);
  const { jumpHref: launch, scenePicker } = usePlaceScenes({
    world, scenes: data ?? [], entryHref: location ? jumpHref(place, location, playBase) : undefined, playBase,
  });
  const image = isPlaceholderThumbnail(place.image) ? undefined : place.image;

  return (
    <PlaceDetail
      overlayShareUrl={new URL(href, window.location.origin).href}
      mobileBackLabel="Back to Profile"
      place={{
        id: place.id,
        title: place.title,
        image,
        coords: location ?? "",
        world: place.world,
        worldName: world,
        ...place.details,
      }}
      creator={creator}
      livePlayers={place.users}
      onClose={close}
      onCreator={(address) => navigate(profileHref(address))}
      jumpHref={launch}
      onJumpIn={launch ? () => trackJumpIn(sid, place.id, launch) : undefined}
      scenePicker={scenePicker}
      {...viewer}
    />
  );
}

function jumpHref(place: ProfilePlace, location: string, playBase?: string): string {
  return place.world ? sceneTravelHref(location, "", playBase) : sceneTravelHref(null, location, playBase);
}

/** A ready Jump In link is a completed handoff on the same click, as the place page records it. */
function trackJumpIn(sid: string, placeId: string, launchUrl: string) {
  const context = { sid, story: "jump-in" as const };
  track("jump_in_started", { place_id: placeId }, context);
  track("jump_in_completed", { place_id: placeId, launch_url: launchUrl }, context);
}

/** The count, saying so when the catalogue holds more than the page shows. */
function countLabel(shown: number, total: number): string {
  const noun = (n: number) => (n === 1 ? "1 place" : `${n} places`);
  return total > shown ? `Showing ${shown} of ${noun(total)}` : noun(shown);
}

/** The profile's Places tab: owned places and worlds, and for the owner also their saved ones. */
export function ProfilePlacesScreen({ profile, profileReady, own, sid }: ProfilePlacesScreenProps) {
  const playBase = useRouteLoaderData<{ playBase: string }>("root")?.playBase;
  const [view, setView] = useState<PlacesView>("places");
  const [detail, setDetail] = useState<{ place: ProfilePlace; href: string; view: PlacesView } | null>(null);
  // Saved places belong to the signed caller, so only the owner gets the switch.
  const showFavorites = own && view === "favorites";
  const { identity } = useAuth();

  const owned = useProfilePlaces(profile.address);
  const favorites = useMyFavoritePlaces(own ? identity : null, showFavorites);
  const ownerAddresses = showFavorites
    ? [...new Set((favorites.data?.places ?? []).flatMap((place) => (place.owner ? [place.owner] : [])))]
    : [];
  const owners = usePlaceOwners(ownerAddresses);

  const self: PlaceCardCreator = {
    name: profile.name,
    profileHref: profileHref(profile.address),
    avatar: profile.avatarUrl || undefined,
    avatarBackground: profile.nameColor,
  };

  /** A saved place's owner, once their profile is read; no "by" row until then or without an owner. */
  function ownerOf(place: ProfilePlace): PlaceCardCreator | undefined {
    if (!place.owner) return undefined;
    if (place.owner === normalizeAddress(profile.address)) return self;
    const found = owners.data?.[place.owner];
    if (!found) return undefined;
    return {
      name: found.name || shortAddress(place.owner),
      profileHref: profileHref(place.owner),
      avatar: found.picture ?? undefined,
      avatarBackground: "var(--dcl-neutrals-pale-black)",
    };
  }

  const list = showFavorites ? favorites : owned;
  let state: PlacesPanelState;
  if (showFavorites && !identity) {
    state = {
      kind: "error",
      message: "Sign in to see your favourites.",
      action: (
        <Button size="md" onClick={() => openSignIn()}>
          Sign in
        </Button>
      ),
    };
  } else if (list.isError && !list.data) {
    state = {
      kind: "error",
      message: showFavorites ? "Your favourites are unavailable right now." : "Places are unavailable right now.",
      action: (
        <Button variant="secondary" size="md" onClick={() => void list.refetch()}>
          Try again
        </Button>
      ),
    };
  } else if (!list.data || (own && !showFavorites && list.data.places.length === 0 && !profileReady)) {
    // The owner's empty state depends on the NAME, so it waits for the profile.
    state = { kind: "loading" };
  } else if (list.data.places.length === 0) {
    state = showFavorites
      ? {
          kind: "empty",
          title: "Nothing saved yet",
          children: (
            <EmptyState
              size="lg"
              iconWash
              icon={<GeneralFavorites size={48} />}
              title="Nothing saved yet"
              titleAnnouncedSeparately
              subtitle="Add favorite Places by tapping the heart on a place card or the map in Decentraland. You'll find them all here."
              actions={<JumpInCTA href={EXPLORE_PLACES_HREF} size="lg" label="Explore places" />}
            />
          ),
        }
      : own
        ? {
            kind: "empty",
            title: OWNER_EMPTY_TITLE,
            children: (
              <PlacesOwnerEmpty
                hasClaimedName={profile.hasClaimedName ?? false}
                manageWorldHref={MANAGE_WORLD_HREF}
                getNameHref={GET_A_NAME_HREF}
              />
            ),
          }
        : { kind: "empty-note", message: "This member has not registered any places yet." };
  } else {
    const cards = list.data.places.map((place) => {
      const location = placeLocation(place);
      const launchUrl = location ? jumpHref(place, location, playBase) : undefined;
      const href = placeHref({ id: place.id, world: place.world, world_name: place.worldName ?? null });
      return {
        id: place.id,
        title: place.title,
        image: place.image,
        href,
        creator: showFavorites ? ownerOf(place) : self,
        coords: location,
        jumpHref: launchUrl,
        onOpen: (event: MouseEvent<HTMLAnchorElement>) => {
          if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
          event.preventDefault();
          setDetail({ place, href, view });
        },
        onJumpIn: launchUrl ? () => trackJumpIn(sid, place.id, launchUrl) : undefined,
      };
    });
    state = { kind: "list", count: countLabel(list.data.places.length, list.data.total), cards };
  }

  return (
    <>
      <ProfilePlaces own={own} view={view} onView={setView} state={state} />
      {detail && (detail.view === "places" || (showFavorites && identity)) && (
        <ProfilePlaceDialog playBase={playBase} place={detail.place} href={detail.href} sid={sid} close={() => setDetail(null)} />
      )}
    </>
  );
}
