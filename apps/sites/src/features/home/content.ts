import {
  catchTheVibeAlanUrl as alanImage,
  catchTheVibeAlanVideoUrl as alanVideo,
  catchTheVibeRoustanUrl as roustanImage,
  catchTheVibeRoustanVideoUrl as roustanVideo,
  weeklyRitualsMondayUrl as monday,
  weeklyRitualsTuesdayUrl as tuesday,
  weeklyRitualsWednesdayUrl as wednesday,
  type SitesLocale,
} from "@dcl/one-ui";
import type { HomeContent } from "@/data/lib/catalyst/landings/home";
import { VIBE_CREATORS } from "@/data/lib/catalyst/landings/vibe-creators";
import { homeEventHref } from "./links";
import { homeCopy } from "./locale";

// Home artwork and the Monday and Tuesday event IDs come from decentraland/sites at cfdfa1a51216f9dc90c5b148686a95e7ee9c2862 (src/data/static-content.ts).
// Wednesday uses a different ID because an admin removed the event listed there.

/** Two creators' clips; names and wallets are public profile data, as on source Sites. */
export const VIBE_CLIPS = [
  {
    id: "alan",
    name: "AlanHowick",
    address: VIBE_CREATORS.alan,
    image: alanImage,
    video: alanVideo,
  },
  {
    id: "roustan",
    name: "Roustan",
    address: VIBE_CREATORS.roustan,
    image: roustanImage,
    video: roustanVideo,
  },
] as const;

export const CAREER_MONDAYS_EVENT_ID = "0795dec0-4862-4f19-a4d5-d0f3c3c3b559";
export const TAKEOVER_TUESDAYS_EVENT_ID =
  "efc2bf0f-bf0d-447a-82a2-fe7a5650ca19";
export const WATCH_PARTY_WEDNESDAYS_EVENT_ID =
  "790c339c-29fa-4664-b677-94d28bd4b6e8";

/** The recurring events and their artwork. */
export const WEEKLY_RITUALS = [
  {
    id: "career-mondays",
    eventId: CAREER_MONDAYS_EVENT_ID,
    image: monday,
  },
  {
    id: "takeover-tuesdays",
    eventId: TAKEOVER_TUESDAYS_EVENT_ID,
    image: tuesday,
  },
  {
    id: "watch-party",
    eventId: WATCH_PARTY_WEDNESDAYS_EVENT_ID,
    image: wednesday,
  },
] as const;

export function homeAgentContent(
  content: HomeContent,
  locale: SitesLocale = "en",
): HomeContent {
  const copy = homeCopy[locale];
  return {
    ...content,
    hero: {
      ...content.hero,
      title: copy.hero.title,
      mobileTitle: copy.hero.mobileTitle,
      subtitle: copy.hero.subtitle,
    },
    rails: content.rails.map((rail) =>
      rail.kind === "rituals"
        ? {
            ...rail,
            items: WEEKLY_RITUALS.map((ritual) => ({
              id: ritual.id,
              title: copy.rituals[ritual.id],
              day: null,
              image: null,
              href: homeEventHref(ritual.eventId),
            })),
          }
        : rail,
    ),
  };
}
