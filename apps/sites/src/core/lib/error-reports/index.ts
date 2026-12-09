// Sites' page error reports to Sentry: the entry point the browser entry installs, and the call a boundary makes for an error it caught.
// Server render errors are not reported here: no server SDK runs.

import { isRouteErrorResponse } from "react-router";

import { addPageErrorSink, reportPageError } from "@explorer-core/lib/pageErrors";

import { isBotUserAgent } from "../telemetry/track";
import { trackedUserDropped } from "../telemetry/tracked-user";
import { sitesReportConfig } from "./config";
import { createSitesReporter, type SitesReportContext } from "./reporter";
import { areaOf, isExplorerPath } from "./rules";

let known: { route?: string; sid?: string; wallet?: string } = {};

/** What the page knows of the visitor and the route on screen; the root sets it when its data or the matched route changes. */
export function setErrorReportContext(next: { route?: string; sid?: string | null; wallet?: string | null }): void {
  known = { route: next.route, sid: next.sid || undefined, wallet: next.wallet || undefined };
}

function context(win: Window): SitesReportContext {
  const pathname = win.location.pathname;
  // the sign-in pages send no wallet to analytics, and a sign-out in progress sends none either
  const area = areaOf(pathname);
  const wallet = area === "auth" || trackedUserDropped() ? undefined : known.wallet;
  return { route: known.route, area, session_id: known.sid, wallet };
}

/** Installs the reporter of the pages that are not the web Explorer's; with no DSN it only claims their errors. */
export function installSitesErrorReports(win: Window): void {
  const config = sitesReportConfig(win);
  // a robot or a driven browser reports its environment, not the product
  const quiet = isBotUserAgent(win.navigator.userAgent) || win.navigator.webdriver === true;
  const reporter =
    config && !quiet
      ? createSitesReporter({
          config,
          load: () => import("@explorer-core/lib/errorReportsSdk").then(({ createBrowserSdk }) => createBrowserSdk()),
          context: () => context(win),
          origins: [win.location.origin, new URL(import.meta.url, win.location.href).origin].filter((origin) => origin !== "null"),
        })
      : undefined;
  // the path is claimed even with nothing to send: a /play document that leaves for a site page keeps the Explorer's reports apart
  addPageErrorSink(win, { owns: (pathname) => !isExplorerPath(pathname), report: (error) => reporter?.report(error) });
}

/** Reports an error a boundary caught, unless it is a route's own response (a 404 or a refusal), which is a page and no failure. */
export function reportCaughtError(error: unknown, details: { flow?: string; extras?: Record<string, string> } = {}): void {
  if (typeof window === "undefined" || isRouteErrorResponse(error) || (error as { name?: unknown } | null)?.name === "AbortError") return;
  reportPageError(window, { kind: "caught", error, ...details });
}
