import type { PlaceCardData, JumpInModalPlace } from "@dcl/one-ui";

import { FOUNDATION_CONTACT_NAME } from "@/data/lib/catalyst/jump/jump";
import type { Destination } from "@/data/lib/catalyst/places/destinations";
import { placeCreatorAddress, type PlaceCreatorProfile } from "@/data/lib/catalyst/places/discover";
import { placeHref } from "@/data/lib/catalyst/places/place-path";
import { sceneTravelHref } from "@/data/lib/catalyst/places/world-scenes";
import { getAvatarBackgroundColor, getDisplayName, syntheticAvatar } from "@web-core/profile/avatarColor";

import type { DetectedPlatform } from "../download/options";
import { jumpInFor, mobileLaunch } from "../jump/mobileLaunch";

export type CreatorProfiles = Record<string, PlaceCreatorProfile>;

/** "SDK" is what sdk-commands writes into every scene it scaffolds: a default, not an author. */
function declaredAuthor(place: Destination): string | undefined {
  const name = place.contact_name?.trim();
  return name && name.toLowerCase() !== "sdk" ? name : undefined;
}

export const FOUNDATION_AVATAR_BACKGROUND = "#9d76e3";

function namedCreator(name: string): NonNullable<PlaceCardData["creator"]> {
  return { name, avatarUrl: syntheticAvatar(name), avatarBackground: getAvatarBackgroundColor(getDisplayName(name, false)) };
}

export function placeCreator(place: Destination, profiles: CreatorProfiles = {}): PlaceCardData["creator"] {
  const author = declaredAuthor(place);
  if (author === FOUNDATION_CONTACT_NAME) return { name: author, foundation: true, avatarBackground: FOUNDATION_AVATAR_BACKGROUND };
  if (!author) {
    const title = place.title?.trim();
    return title ? namedCreator(title) : undefined;
  }
  const address = placeCreatorAddress(place);
  if (!address) return namedCreator(author);
  const profile = profiles[address];
  return {
    name: author,
    href: `/profile/${address}`,
    avatarUrl: profile?.avatarUrl ?? syntheticAvatar(author),
    avatarBackground: getAvatarBackgroundColor(profile ? getDisplayName(profile.name, profile.claimed === true, address) : ""),
  };
}

export function creatorAddresses(places: readonly Destination[]): string[] {
  const out = new Set<string>();
  for (const place of places) {
    const author = declaredAuthor(place);
    const address = author && author !== FOUNDATION_CONTACT_NAME ? placeCreatorAddress(place) : undefined;
    if (address) out.add(address);
  }
  return [...out];
}

export function creatorBatches(groups: readonly (readonly Destination[])[]): string[][] {
  return groups.map(creatorAddresses).filter((addresses) => addresses.length > 0);
}

function coordinates(place: Destination): [number, number] {
  const match = /^(-?\d+),(-?\d+)$/.exec(place.base_position ?? "");
  return match ? [Number(match[1]), Number(match[2])] : [0, 0];
}

export function placeJumpIn(place: Destination, platform: DetectedPlatform) {
  const realm = place.world ? (place.world_name ?? undefined) : undefined;
  return jumpInFor(
    sceneTravelHref(realm ?? null, place.base_position),
    mobileLaunch(platform, { coordinates: coordinates(place), ...(realm ? { realm } : {}) }),
  );
}

export function usersLabel(count: number): string {
  return count === 1 ? "1 person in-world" : `${count} people in-world`;
}

export function placeCard(place: Destination, platform: DetectedPlatform, profiles?: CreatorProfiles): PlaceCardData {
  const users = place.user_count ?? 0;
  const creator = placeCreator(place, profiles);
  const coords = place.world ? (place.world_name ?? undefined) : place.base_position || undefined;
  const { jumpInHref } = placeJumpIn(place, platform);
  return {
    id: place.id,
    title: place.title?.trim() || "Untitled place",
    image: place.image || null,
    href: placeHref(place),
    ...(users > 0 ? { users, usersLabel: usersLabel(users) } : {}),
    ...(creator ? { creator } : {}),
    ...(coords ? { coords } : {}),
    featured: place.highlighted,
    ...(place.like_rate == null ? {} : { rating: Math.round(place.like_rate * 100) }),
    live: place.live,
    ...(place.live_event_name ? { liveEventName: place.live_event_name } : {}),
    ...(jumpInHref ? { jumpHref: jumpInHref } : {}),
  };
}

export function modalPlace(place: Destination, card: PlaceCardData, origin: string): JumpInModalPlace {
  return {
    title: card.title,
    image: card.image,
    ...(place.description ? { description: place.description } : {}),
    ...(card.creator ? { creator: card.creator } : {}),
    ...(card.coords ? { coords: card.coords } : {}),
    ...(card.jumpHref ? { jumpHref: card.jumpHref } : {}),
    shareUrl: `${origin}${card.href}`,
  };
}
