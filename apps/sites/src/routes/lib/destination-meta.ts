import type { MetaDescriptor } from "react-router";

import { readJumpTarget } from "@/data/lib/catalyst/jump/jump";
import type { Event } from "@/data/lib/catalyst/places/events";
import type { Place } from "@/data/lib/catalyst/schema";
import { placeHref } from "@/data/lib/catalyst/places/place-path";

import { SITE_NAME, absoluteUrl, notFoundMeta, oneLine, socialMeta, SCHEMA_ORG, absoluteImage } from "./social-meta";

type Section = { title: string; description: string };

export const EVENTS_SECTION: Section = {
  title: "Events in Decentraland",
  description: "Live events and places happening right now in Decentraland.",
};

export const PLACES_SECTION: Section = {
  title: "Places in Decentraland",
  description: "Explore the worlds, games and scenes people are in right now in Decentraland.",
};

export type DestinationCard = { title: string; description: string; image?: string };

type CatalogueRow = { title: string | null; description: string | null; image: string | null };

export function sectionCard(section: Section): DestinationCard {
  return { title: section.title, description: section.description };
}

export function eventCard(event: Pick<Event, "name" | "description" | "image"> & { scene_name?: string | null }): DestinationCard {
  const scene = oneLine(event.scene_name);
  return {
    title: `${oneLine(event.name) ?? EVENTS_SECTION.title}${scene ? ` at ${scene}` : ""}`,
    description: oneLine(event.description) ?? EVENTS_SECTION.description,
    image: absoluteImage(undefined, event.image),
  };
}

export function worldCard(name: string, row?: CatalogueRow | null): DestinationCard {
  return {
    title: oneLine(row?.title) ?? `Visit ${name} in Decentraland`,
    description: oneLine(row?.description) ?? `Discover ${name}, a Decentraland world.`,
    image: absoluteImage(undefined, row?.image),
  };
}

export function parcelCard(position: string, row?: CatalogueRow | null): DestinationCard {
  return {
    title: oneLine(row?.title) ?? `Explore (${position}) in Decentraland`,
    description: oneLine(row?.description) ?? `Discover what's happening at coordinates ${position} in Decentraland.`,
    image: absoluteImage(undefined, row?.image),
  };
}

export function destinationMeta(card: DestinationCard, options: { url?: string; jsonLd?: readonly object[] } = {}): MetaDescriptor[] {
  return socialMeta({ title: `${card.title} | ${SITE_NAME}`, description: card.description, image: card.image, ...options });
}

const isoDate = (value: string | null | undefined) => {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
};

function occurrence(event: Event): { start?: string; end?: string } {
  const next = isoDate(event.next_start_at);
  return next ? { start: next, end: isoDate(event.next_finish_at) } : { start: isoDate(event.start_at), end: isoDate(event.finish_at) };
}

export function eventJsonLd(event: Event, url: string): object | null {
  const name = oneLine(event.name);
  if (!name || event.approved !== true || event.rejected === true) return null;
  const scene = oneLine(event.scene_name);
  const parcel = event.world !== true && event.x != null && event.y != null ? `${event.x},${event.y}` : null;
  const where = [scene, parcel ? `Genesis City parcel ${parcel}` : null].filter(Boolean).join(", ");
  const { start, end } = occurrence(event);
  const description = oneLine(event.description);
  const image = absoluteImage(undefined, event.image);
  const organizer = oneLine(event.user_name);
  return {
    "@context": SCHEMA_ORG,
    "@type": "Event",
    name,
    url,
    eventAttendanceMode: `${SCHEMA_ORG}/OnlineEventAttendanceMode`,
    eventStatus: `${SCHEMA_ORG}/EventScheduled`,
    location: { "@type": "VirtualLocation", url, ...(where ? { name: where } : {}) },
    ...(description ? { description } : {}),
    ...(start ? { startDate: start } : {}),
    ...(start && end ? { endDate: end } : {}),
    ...(image ? { image } : {}),
    ...(organizer ? { organizer: { "@type": "Person", name: organizer } } : {}),
  };
}

export function placeJsonLd(place: Place, url: string): object | null {
  const name = oneLine(place.title);
  if (!name) return null;
  const description = oneLine(place.description);
  const image = absoluteImage(undefined, place.image);
  const keywords = place.categories.filter((category) => category.trim()).join(", ");
  const worldName = place.world ? oneLine(place.world_name)?.toLowerCase() : undefined;
  const parcel = place.world ? undefined : oneLine(place.base_position) ?? oneLine(place.positions[0]);
  return {
    "@context": SCHEMA_ORG,
    "@type": "Place",
    name,
    url,
    ...(description ? { description } : {}),
    ...(image ? { image } : {}),
    ...(keywords ? { keywords } : {}),
    ...(worldName ? { additionalProperty: [{ "@type": "PropertyValue", name: "world", value: worldName }] } : {}),
    ...(parcel
      ? {
          containedInPlace: { "@type": "Place", name: "Genesis City" },
          additionalProperty: [{ "@type": "PropertyValue", name: "parcel", value: parcel }],
        }
      : {}),
  };
}

export function jumpCanonicalPath(pathname: string, params: URLSearchParams, kind: "event" | "place"): string {
  const path = pathname.replace(/\/+$/, "") || "/";
  const target = readJumpTarget(params);
  if (kind === "event" && target.id && target.validId) return `${path}?id=${encodeURIComponent(target.id)}`;
  if (target.realm) return `${path}?world=${encodeURIComponent(target.realm)}`;
  const position = jumpPosition(params);
  return position ? `${path}?position=${position}` : path;
}

export function jumpPosition(params: URLSearchParams): string | undefined {
  const target = readJumpTarget(params);
  return params.get("position")?.trim() && target.validPosition ? target.coordinates.join(",") : undefined;
}

export const eventCanonicalPath = (id: string) => `/events?id=${encodeURIComponent(id)}`;

export function eventsListingJsonLd(base: string, lists: { name: string; events: readonly Event[] }[]): object {
  const graph = lists.map(({ name, events }) => {
    const items = events.flatMap((event) => {
      const title = oneLine(event.name);
      const url = absoluteUrl(base, eventCanonicalPath(event.id));
      return title && url ? [{ url, name: title }] : [];
    });
    return {
      "@type": "ItemList",
      name,
      numberOfItems: items.length,
      itemListElement: items.map((item, index) => ({ "@type": "ListItem", position: index + 1, ...item })),
    };
  });
  return { "@context": SCHEMA_ORG, "@graph": graph };
}

export function placeDetailMeta(
  data: { place: Place | null; unavailable: boolean } | undefined,
  base: string | undefined,
  unavailable: DestinationCard,
  unavailablePath: string,
) {
  const place = data?.place;
  if (place) {
    const url = absoluteUrl(base, placeHref(place));
    const card = place.world && place.world_name ? worldCard(place.world_name.toLowerCase(), place) : parcelCard(place.base_position, place);
    const jsonLd = url ? placeJsonLd(place, url) : null;
    return destinationMeta(card, { url, jsonLd: jsonLd ? [jsonLd] : undefined });
  }
  if (data && !data.unavailable) return notFoundMeta();
  return destinationMeta(unavailable, { url: absoluteUrl(base, unavailablePath) });
}
