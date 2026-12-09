import type { SitesReportConfig } from "./reporter";

type PublicConfig = { SITES_SENTRY_DSN?: string; commitHash?: string };

/** The DSN of Sites' Sentry project from the page's public config (the root loader), else the build's `VITE_SITES_SENTRY_DSN`. */
function dsn(win: Window): string {
  const published = (win as unknown as { __DCL_PUBLIC__?: PublicConfig }).__DCL_PUBLIC__?.SITES_SENTRY_DSN;
  const built = (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_SITES_SENTRY_DSN;
  return (published || built || "").trim();
}

/** The release of this build: the short commit the image was built from, none when the deployment names none. */
function release(win: Window): string | undefined {
  const commit = (win as unknown as { __DCL_PUBLIC__?: PublicConfig }).__DCL_PUBLIC__?.commitHash?.trim();
  return commit ? `sites-${commit.replace(/^([0-9a-f]{9})[0-9a-f]{31}$/, "$1")}` : undefined;
}

/** The reporter's config, or null when no DSN is set: then nothing is loaded or sent. */
export function sitesReportConfig(win: Window): SitesReportConfig | null {
  const key = dsn(win);
  if (!key) return null;
  const rel = release(win);
  return { dsn: key, ...(rel ? { release: rel } : {}), environment: import.meta.env.DEV ? "dev" : "prod" };
}
