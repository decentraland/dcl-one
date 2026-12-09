// Sites' reporter: it sends only the errors of this site's own pages, loads the SDK on the first one and holds what came before it loaded.
// With no config it is never built, and a page that fails nowhere downloads and sends nothing.

import { Debounce, mechanismOf, pageKey, thrownValue, type PageError, type Sdk } from "@explorer-core/lib/errorReportsCommon";

import { isOwnError, reviewSitesEvent } from "./rules";

export type SitesReportConfig = { dsn: string; release?: string; environment: string };

/** What is true of the page when an error is raised; it becomes the tags of the event. */
export type SitesReportContext = { route?: string; area: string; session_id?: string; wallet?: string };

export type SitesReporterDeps = {
  config: SitesReportConfig;
  /** Loads the SDK; called once, on the first error. */
  load: () => Promise<Sdk>;
  context: () => SitesReportContext;
  /** The origins whose scripts are this site's own. */
  origins: readonly string[];
};

// Errors held while the SDK loads; a page that raises more than this before it is up loses the rest.
const MAX_PENDING = 20;

const cleanTags = (context: SitesReportContext, flow?: string): Record<string, string> =>
  Object.fromEntries(Object.entries({ ...context, flow }).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== ""));

export function createSitesReporter({ config, load, context, origins }: SitesReporterDeps): { report: (error: PageError) => void } {
  const debounce = new Debounce();
  let sdk: Sdk | undefined;
  let loading = false;
  let failed = false;
  let pending: Array<() => void> = [];

  const send = (target: Sdk, error: PageError, tags: Record<string, string>): void => {
    target.caught(thrownValue(error), { level: "error", mechanism: mechanismOf(error.kind), handled: error.kind === "caught", tags, ...(error.extras ? { extras: error.extras } : {}) });
  };

  const start = (): void => {
    loading = true;
    load().then(
      (loaded) => {
        loaded.start({
          ...config,
          // nothing is held back after the gates the page applied before it asked for the SDK
          canSend: () => true,
          // no breadcrumbs: clicks, console lines and fetches are not collected
          maxBreadcrumbs: 0,
          beforeSend: (event) => {
            const reviewed = reviewSitesEvent(event, origins);
            return reviewed && debounce.admit(pageKey(reviewed)) ? reviewed : null;
          },
        });
        sdk = loaded;
        pending.forEach((run) => run());
        pending = [];
      },
      () => {
        failed = true;
        pending = [];
      },
    );
  };

  return {
    report(error) {
      // the SDK is not fetched for an error of a script that is not ours
      if (failed || !isOwnError(error, origins)) return;
      const tags = cleanTags(context(), error.flow);
      if (sdk) return send(sdk, error, tags);
      if (pending.length < MAX_PENDING) pending.push(() => send(sdk!, error, tags));
      if (!loading) start();
    },
  };
}
