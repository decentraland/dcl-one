import { type SitesLocale, sitesLanguage } from "@dcl/one-ui";

import type { publicBase } from "./social-meta";

// Another tab may have saved a different language in the cookie, so the title follows this tab's choice.
let pickedInTab: SitesLocale | undefined;

export function notePickedLocale(locale: SitesLocale): void {
  pickedInTab = locale;
}

/** The language for a localized route's head, resolved in the same order as the root layout's body. */
export function metaLocale(matches: Parameters<typeof publicBase>[0]): SitesLocale {
  const loaderLocale = (id: string) =>
    (matches.find((match) => match?.id === id)?.loaderData as { locale?: SitesLocale } | undefined)?.locale;
  return sitesLanguage(
    loaderLocale("routes/download_success") ??
      pickedInTab ??
      loaderLocale("routes/_index") ??
      loaderLocale("root") ??
      "en",
  ).code;
}
