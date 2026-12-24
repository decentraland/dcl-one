import { sitesLanguage, type SitesLocale } from "@dcl/one-ui";

import { parseCookies } from "@/core/lib/telemetry/session";

import type { publicBase } from "./social-meta";

/** The language for a localized route's head. */
export function metaLocale(matches: Parameters<typeof publicBase>[0]): SitesLocale {
  const root = matches.find((match) => match?.id === "root")?.loaderData as { locale?: SitesLocale } | undefined;
  // The footer saves a new language without reloading the root loader.
  const selected = typeof document === "undefined" ? undefined : parseCookies(document.cookie).lang;
  return sitesLanguage(selected ?? root?.locale).code;
}
