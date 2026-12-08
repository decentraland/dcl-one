import type { JumpCardProps } from "@dcl/one-ui";

import {
  eventHasEnded,
  formatEventStart,
  formatLocation,
  FOUNDATION_CONTACT_NAME,
  jumpTravelHref,
  type JumpCard,
} from "@/data/lib/catalyst/jump/jump";
import type { JumpCreator } from "@/data/lib/catalyst/jump/jump.server";
import { getAvatarBackgroundColor, getDisplayName } from "@web-core/profile/avatarColor";

export type JumpCardView = Omit<JumpCardProps, "actions">;

function profileHref(address: string): string {
  return `/profile/${encodeURIComponent(address.toLowerCase())}`;
}

export function cardProps(card: JumpCard, creator: JumpCreator | null, now = Date.now()): JumpCardView {
  const address = creator?.address ?? card.creatorAddress;
  const foundation = !creator && card.kind === "place" && card.creatorName === FOUNDATION_CONTACT_NAME;
  const props: JumpCardView = {
    kind: card.kind,
    title: card.title,
    creator: {
      name: creator?.name || card.creatorName,
      avatar: creator?.avatar,
      color: creator
        ? getAvatarBackgroundColor(getDisplayName(creator.name, creator.hasClaimedName, creator.address))
        : undefined,
      foundation,
      href: address ? profileHref(address) : undefined,
    },
    image: card.image,
    description: card.description,
    location: { world: card.realm, parcel: formatLocation(card.coordinates) },
  };
  if (!card.event) {
    if (card.userCount > 0) props.badge = { kind: "players", count: card.userCount };
    props.jumpInHref = jumpTravelHref(card);
    return props;
  }
  const { live, startAt, finishAt, totalAttendees } = card.event;
  const ended = eventHasEnded(finishAt, now);
  const start = formatEventStart(startAt, "UTC");
  if (start && startAt) {
    props.when = ended ? { label: "Event has ended", ended: true } : { label: start, ended: false, dateTime: startAt };
  }
  props.badge = live ? { kind: "live", count: card.userCount } : { kind: "attendees", count: totalAttendees };
  if (live) props.jumpInHref = jumpTravelHref(card);
  return props;
}

export type EventActionState = "none" | "deleted" | "ended" | "live" | "upcoming";

export function eventActionState(card: JumpCard, now = Date.now()): EventActionState {
  if (!card.event) return "none";
  if (card.event.deleted) return "deleted";
  if (!card.event.startAt) return card.event.live ? "live" : "none";
  if (card.event.live) return "live";
  return eventHasEnded(card.event.finishAt, now) ? "ended" : "upcoming";
}
