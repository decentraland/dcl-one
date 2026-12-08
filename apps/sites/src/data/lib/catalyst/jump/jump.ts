import { sceneTravelHref } from "../places/world-scenes";

const DEFAULT_POSITION = "0,0";
const DEFAULT_REALM = "main";

export type ParsedPosition = { coordinates: [number, number]; isValid: boolean };

/** The places and events services accept up to three digits per side (explore `POSITION_PATTERN`). */
const COORDINATE = /^-?\d{1,3}$/;

export function parsePosition(value: string): ParsedPosition {
  const tokens = value.split(/[,.]/).map((token) => token.trim());
  if (tokens.length !== 2 || !tokens.every((token) => COORDINATE.test(token))) {
    return { coordinates: [0, 0], isValid: false };
  }
  const [x, y] = tokens.map(Number);
  return { coordinates: [x, y], isValid: true };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ENS = /^[a-zA-Z0-9._-]+\.eth$/;

export function isEnsRealm(value: string | undefined): value is `${string}.eth` {
  return value !== undefined && ENS.test(value);
}

export type JumpTarget = {
  coordinates: [number, number];
  validPosition: boolean;
  validRealm: boolean;
  validId: boolean;
  lookup: [number, number] | undefined;
  realm: string | undefined;
  id: string | null;
};

/**
 * `?world=` is the alias older clients emit for `?realm=`. Only `main` (Genesis City) and a World name
 * are realms: anything else (`brai`, a server name, a URL) makes the link invalid, so it never lands on
 * an unrelated Genesis City card nor points the explorer at a realm of its choosing.
 */
export function readJumpTarget(params: URLSearchParams): JumpTarget {
  const rawPosition = params.get("position")?.trim() || null;
  const parsed = parsePosition(rawPosition ?? DEFAULT_POSITION);
  const realmParam = (params.get("realm")?.trim() || params.get("world")?.trim() || DEFAULT_REALM).toLowerCase();
  const realm = isEnsRealm(realmParam) ? realmParam : undefined;
  const id = params.get("id")?.trim() ?? "";
  return {
    coordinates: parsed.coordinates,
    validPosition: parsed.isValid,
    validRealm: realmParam === DEFAULT_REALM || realm !== undefined,
    lookup: rawPosition !== null || !realm ? parsed.coordinates : undefined,
    realm,
    id: id || null,
    validId: !id || UUID.test(id),
  };
}

export type JumpCard = {
  kind: "place" | "event";
  title: string;
  creatorAddress?: string;
  creatorName: string;
  image?: string;
  description?: string;
  coordinates: [number, number];
  realm?: string;
  userCount: number;
  event?: {
    id: string;
    startAt: string | null;
    finishAt: string | null;
    live: boolean;
    totalAttendees: number;
    deleted: boolean;
  };
};

export type JumpPlaceRecord = {
  title: string | null;
  description: string | null;
  image: string | null;
  base_position: string;
  owner: string | null;
  contact_name: string | null;
  user_count: number | null;
  world: boolean;
  world_name: string | null;
};

export const FOUNDATION_CONTACT_NAME = "Decentraland Foundation";
const ETH_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/**
 * The scene's own contact wins over `owner`: the owner is whoever holds the land or name.
 * A wallet `owner` never stands in as the name; a non-wallet `owner` is a display string and can.
 */
/** The card shows the scene's base parcel whichever parcel the link named, as decentraland.org does. */
export function toPlaceCard(place: JumpPlaceRecord): JumpCard {
  const coordinates = parsePosition(place.base_position).coordinates;
  const ownerAddress = place.owner && ETH_ADDRESS.test(place.owner) ? place.owner : undefined;
  const worldName = place.world_name?.toLowerCase();
  return {
    kind: "place",
    title: place.title ?? "",
    creatorAddress: ownerAddress,
    creatorName: place.contact_name || (ownerAddress ? "" : place.owner) || "Unknown",
    image: place.image || undefined,
    description: place.description || undefined,
    coordinates,
    realm: place.world && isEnsRealm(worldName) ? worldName : undefined,
    userCount: place.user_count ?? 0,
  };
}

export function genericPlaceCard(coordinates: [number, number], realm: string | undefined): JumpCard {
  return { kind: "place", title: realm ?? "", creatorName: "Unknown", coordinates, realm, userCount: 0 };
}

export type JumpEventRecord = {
  id: string;
  name: string;
  image: string | null;
  description: string | null;
  next_start_at: string | null;
  next_finish_at: string | null;
  coordinates: [number, number];
  user: string | null;
  user_name: string | null;
  scene_name?: string | null;
  total_attendees: number;
  live: boolean;
  world: boolean;
  server: string | null;
  deleted_by_user: boolean;
  deleted_by_admin: boolean;
};

/** A World event travels to its server; a Genesis City one to its parcel. */
/** Held to the same rule as a link's realm: only a World name travels as a realm. */
export function eventRealm(event: { world?: boolean; server?: string | null }): string | undefined {
  const realm = event.world && event.server ? event.server.toLowerCase() : undefined;
  return isEnsRealm(realm) ? realm : undefined;
}

export function toEventCard(event: JumpEventRecord): JumpCard {
  const deleted = event.deleted_by_user || event.deleted_by_admin;
  return {
    kind: "event",
    title: event.name,
    creatorAddress: event.user ?? undefined,
    creatorName: event.user_name || "Unknown",
    image: event.image || undefined,
    description: event.description || undefined,
    coordinates: event.coordinates,
    realm: eventRealm(event),
    userCount: 0,
    event: {
      id: event.id,
      startAt: event.next_start_at,
      finishAt: deleted ? null : event.next_finish_at,
      live: deleted ? false : event.live,
      totalAttendees: event.total_attendees,
      deleted,
    },
  };
}

export function eventHasEnded(finishAt: string | null | undefined, now = Date.now()): boolean {
  if (!finishAt) return false;
  const at = new Date(finishAt).getTime();
  return !Number.isNaN(at) && now > at;
}

export function formatEventStart(iso: string | null, timeZone?: string): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
    timeZone,
  });
}

export function formatLocation([x, y]: [number, number]): string {
  return `${x}, ${y}`;
}

export function jumpTravelHref(card: Pick<JumpCard, "coordinates" | "realm">): string {
  return sceneTravelHref(card.realm ?? null, card.coordinates.join(","));
}

export function eventShareUrl(origin: string, eventId: string, card: Pick<JumpCard, "coordinates" | "realm">): string {
  const url = new URL("/jump/events", origin);
  url.searchParams.set("id", eventId);
  url.searchParams.set("position", card.coordinates.join(","));
  if (card.realm) url.searchParams.set("realm", card.realm);
  return url.toString();
}

function calendarStamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

export function googleCalendarUrl(
  event: { title: string; description?: string; startAt: string | null; finishAt: string | null },
  shareUrl: string,
): string | null {
  if (!event.startAt || !event.finishAt) return null;
  const start = new Date(event.startAt);
  const finish = new Date(event.finishAt);
  if (Number.isNaN(start.getTime()) || Number.isNaN(finish.getTime())) return null;
  const details = event.description ? `${event.description}\n\nJump In: ${shareUrl}` : `Jump In: ${shareUrl}`;
  const params = new URLSearchParams({
    text: event.title,
    details,
    dates: `${calendarStamp(start)}/${calendarStamp(finish)}`,
  });
  return `https://calendar.google.com/calendar/r/eventedit?${params}`;
}
