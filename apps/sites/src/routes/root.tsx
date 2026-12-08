import { useEffect, useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  isRouteErrorResponse,
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  useRouteLoaderData,
  useMatches,
} from "react-router";

import "@dcl/one-ui/foundations/colors/colors.css";
import "@dcl/one-ui/foundations/spacing/spacing.css";
import "@dcl/one-ui/foundations/layout/layout.css";
import "@dcl/one-ui/apps/sites/profile-tokens.css";
import "@dcl/one-ui/apps/sites/inter.css";
import "./app.css";
import {
  dclLogoUrl as logo,
  StatusPage,
  SitesLocaleContext,
  sitesLanguage,
  type SitesLocale,
  type SitesLocaleHandle,
  ThumbnailPublicBase,
} from "@dcl/one-ui";

import { QUERY_CLIENT_CONFIG } from "@/core/lib/query/defaults";
import ChromeAuthBridge from "@/features/components/chrome/ChromeAuthBridge";
import ChromeNavBridge from "@/features/components/chrome/ChromeNavBridge";
import RoutePending, { NAV_PENDING_SCRIPT } from "@/features/components/chrome/RoutePending";
import EmbedBridge from "@/features/components/chrome/EmbedBridge";
import { reloadingForAccount } from "@/features/components/chrome/explorer-host";
import { sessionChangePending, useSessionChangeRevalidation } from "@/data/lib/auth/session-change";
import NotFoundPage from "@/features/not-found/NotFoundPage";
import { EMBED_BOOT_SCRIPT } from "@/core/lib/embed";
import { isShopPath } from "./shop/native-contract";
import type { ShouldRevalidateFunctionArgs } from "react-router";
import { isPublicResponsePath, pageSid, parseCookies, publicResponseContext, readVerifiedWallet, sessionMiddleware } from "@/core/lib/telemetry/session";
import { useNotFoundPageView, useRoutePageView } from "@/core/lib/telemetry/page-view";
import { sitesSegmentPublicConfig } from "@/core/lib/telemetry/public-config.server";
import { readWallet } from "@/data/lib/auth/wallet-cookie";
import { browserCatalystBase } from "@/data/lib/catalyst/bases";
import { isCommitteeMember } from "@/data/lib/catalyst/creator-hub/committee-membership.server";
import { nodeAbout } from "@/data/lib/catalyst/node-network.server";
import { followsNodeNetwork, isDecentralandHost } from "@/data/lib/creators/config/env";
import { intercomAppId } from "@/data/lib/help/config.server";
import { serverShopApiMode } from "@/data/lib/shop/mode";
import { homeMeta, notFoundMeta } from "./lib/social-meta";
import type { Route } from "./+types/root";

export const middleware = [sessionMiddleware];

export async function loader({ request, context }: Route.LoaderArgs) {
  const thirdwebClientId =
    (typeof process !== "undefined" && process.env.THIRDWEB_CLIENT_ID) || "";
  const walletConnectProjectId = process.env.WALLETCONNECT_PROJECT_ID || "";
  const magicApiKey = process.env.MAGIC_API_KEY || "";
  const { segmentWriteKey, segmentApiHost } = sitesSegmentPublicConfig();
  const shopSegmentWriteKey = process.env.SHOP_SEGMENT_WRITE_KEY || process.env.VITE_SHOP_SEGMENT_WRITE_KEY || "";
  const authSegmentWriteKey = process.env.AUTH_SEGMENT_WRITE_KEY || process.env.VITE_AUTH_SEGMENT_WRITE_KEY || "";
  const docsBase = (typeof process !== "undefined" && process.env.DOCS_BASE) || "";
  const commitHash = (typeof process !== "undefined" && process.env.COMMIT_HASH) || "";
  const pulseServer = (typeof process !== "undefined" && process.env.PUBLIC_PULSE_SERVER) || "";
  const catalystBase = browserCatalystBase();
  const requestUrl = new URL(request.url);
  const forwardedScheme = request.headers.get("x-forwarded-proto");
  if (forwardedScheme === "http" || forwardedScheme === "https") requestUrl.protocol = forwardedScheme + ":";
  const shopApiMode = serverShopApiMode();
  const shared = context.get(publicResponseContext);
  const wallet = shared ? null : readWallet(request);
  const [about, committee] = await Promise.all([
    // A local node's lambdas address is the token metadata base its builder accepts, so it is read there too.
    isDecentralandHost(requestUrl.host) ? undefined : nodeAbout(),
    wallet && isCreatorPath(requestUrl.pathname)
      ? isCommitteeMember(wallet, request.signal).catch(() => false)
      : false
  ]);
  return {
    thirdwebClientId,
    walletConnectProjectId,
    magicApiKey,
    segmentWriteKey,
    segmentApiHost,
    shopSegmentWriteKey,
    authSegmentWriteKey,
    docsBase,
    commitHash,
    pulseServer,
    /** The Intercom workspace of the Create pages' help chat; empty when the deployment turned it off. */
    intercomAppId: intercomAppId(),
    /** The node's Ethereum network id, where the Creator Hub's environment follows it. */
    nodeNetworkId: followsNodeNetwork(requestUrl.host) ? about?.networkId : undefined,
    /** The address the node serves lambdas at, which a collection it publishes names as its token metadata base. */
    nodeLambdasUrl: about?.lambdasUrl,
    catalystBase,
    publicPageBase: catalystBase || requestUrl.origin,
    shopApiMode,
    wallet,
    locale: shared ? undefined : sitesLanguage(parseCookies(request.headers.get("cookie")).lang).code,
    committee,
    sid: pageSid(request, context),
    analyticsUserId: shared ? null : readVerifiedWallet(request),
  };
}

let rootNamesNoVisitor = false;

export function noteRootSid(sid: string | null | undefined): void {
  rootNamesNoVisitor = sid === null;
}

const CREATOR_PATH = /^\/(create|creator-hub)(\/|$)/i;
function isCreatorPath(pathname: string): boolean {
  return CREATOR_PATH.test(pathname);
}

export function shouldRevalidate({
  currentUrl,
  nextUrl,
  formMethod,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  if (sessionChangePending()) {
    return true;
  }
  if (formMethod) {
    return defaultShouldRevalidate;
  }
  if (reloadingForAccount()) {
    return true;
  }
  if (currentUrl.pathname === nextUrl.pathname) {
    return false;
  }
  if (isPublicResponsePath(currentUrl.pathname) && !isPublicResponsePath(nextUrl.pathname)) {
    return true;
  }
  if (rootNamesNoVisitor) {
    return true;
  }
  if (isCreatorPath(nextUrl.pathname) && !isCreatorPath(currentUrl.pathname)) {
    return true;
  }
  if (isShopPath(currentUrl.pathname) && isShopPath(nextUrl.pathname)) {
    return false;
  }
  return defaultShouldRevalidate;
}

/**
 * The shell card for pages without a head of their own: naming the home page there would tell search engines those
 * pages duplicate it. The 404 of an unknown path has no card.
 */
export function meta({ error }: Route.MetaArgs) {
  if (isRouteErrorResponse(error) && error.status === 404) return notFoundMeta();
  return homeMeta(undefined);
}

export type HeadScriptHandle = { headScript?: string };

/**
 * The matched routes' head scripts. Only the server-sent document runs them: a script added by a client render through
 * `innerHTML` does not run. A route therefore gives the browser bundle an empty text, and hydration keeps the server's.
 */
export function RouteHeadScripts() {
  return useMatches().map(({ id, handle }) => {
    const script = (handle as HeadScriptHandle | undefined)?.headScript;
    return script === undefined ? null : (
      // eslint-disable-next-line react/no-danger
      <script key={id} suppressHydrationWarning dangerouslySetInnerHTML={{ __html: script }} />
    );
  });
}

export function Layout({ children }: { children: React.ReactNode }) {
  const data = useRouteLoaderData("root") as
    | { thirdwebClientId?: string; walletConnectProjectId?: string; magicApiKey?: string; segmentWriteKey?: string; segmentApiHost?: string; shopSegmentWriteKey?: string; authSegmentWriteKey?: string; docsBase?: string; commitHash?: string; pulseServer?: string; nodeNetworkId?: number; nodeLambdasUrl?: string; catalystBase?: string; publicPageBase?: string; shopApiMode?: string; locale?: SitesLocale }
    | undefined;
  const [selectedLocale, setLocale] = useState<SitesLocale>();
  const homeData = useRouteLoaderData("routes/_index") as { locale?: SitesLocale } | undefined;
  const locale = selectedLocale ?? homeData?.locale ?? data?.locale ?? "en";
  const localized = useMatches().some(({ handle }) => (handle as SitesLocaleHandle | undefined)?.sitesLocalized === true);
  const publicEnv = JSON.stringify({
    thirdwebClientId: data?.thirdwebClientId ?? "",
    walletConnectProjectId: data?.walletConnectProjectId ?? "",
    magicApiKey: data?.magicApiKey ?? "",
    SEGMENT_WRITE_KEY: data?.segmentWriteKey ?? "",
    SEGMENT_API_HOST: data?.segmentApiHost ?? "",
    SHOP_SEGMENT_WRITE_KEY: data?.shopSegmentWriteKey ?? "",
    AUTH_SEGMENT_WRITE_KEY: data?.authSegmentWriteKey ?? "",
    docsBase: data?.docsBase ?? "",
    commitHash: data?.commitHash ?? "",
    pulseServer: data?.pulseServer ?? "",
    nodeNetworkId: data?.nodeNetworkId,
    nodeLambdasUrl: data?.nodeLambdasUrl,
  }).replace(/</g, "\\u003c");
  const catalystBase = data?.catalystBase
    ? `;window.__CATALYST_BASE__=${JSON.stringify(data.catalystBase).replace(/</g, "\\u003c")}`
    : "";
  const shopApiMode = data?.shopApiMode === "legacy" ? `;window.__SHOP_API_MODE__="legacy"` : "";

  return (
    <html lang={localized ? locale : "en"} suppressHydrationWarning>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <script
          // eslint-disable-next-line react/no-danger
          dangerouslySetInnerHTML={{
            // Set Zod's shared configuration before route modules construct schemas.
            // Even its caught eval capability probe produces a CSP violation.
            __html: `globalThis.__zod_globalConfig={...globalThis.__zod_globalConfig,jitless:true};window.__DCL_PUBLIC__=${publicEnv}${catalystBase}${shopApiMode}`,
          }}
        />
        <script
          // eslint-disable-next-line react/no-danger
          dangerouslySetInnerHTML={{ __html: EMBED_BOOT_SCRIPT }}
        />
        <script
          // eslint-disable-next-line react/no-danger
          dangerouslySetInnerHTML={{ __html: NAV_PENDING_SCRIPT }}
        />
        <RouteHeadScripts />
        <link rel="icon" type="image/svg+xml" href={logo} />
        <Meta />
        <Links />
      </head>
      <body>
        <SitesLocaleContext.Provider value={{ locale, onSelect: setLocale }}>
          <ThumbnailPublicBase.Provider value={data?.publicPageBase ?? ""}>
            {children}
          </ThumbnailPublicBase.Provider>
        </SitesLocaleContext.Provider>
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

const CLIENT_ERROR_ENDPOINT = "/internal/client-error";
const CLIENT_ERROR_BUDGET = 10;
const CLIENT_ERROR_DEDUPE_MS = 60_000;

function installClientErrorReporter(): () => void {
  if (typeof window === "undefined") return () => {};
  if ((navigator as Navigator & { webdriver?: boolean }).webdriver) return () => {};

  const seen = new Map<string, number>();
  let sent = 0;
  let reporting = false;

  const report = (name: string, message: string, stack: string) => {
    if (reporting || sent >= CLIENT_ERROR_BUDGET) return;
    const now = Date.now();
    const key = `${name}:${message}`;
    const last = seen.get(key);
    if (last !== undefined && now - last < CLIENT_ERROR_DEDUPE_MS) return;
    reporting = true;
    try {
      seen.set(key, now);
      sent += 1;
      void fetch(CLIENT_ERROR_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message,
          name,
          stack,
          url: window.location.href,
          ua: navigator.userAgent,
          ts: new Date(now).toISOString(),
        }),
        keepalive: true,
      }).catch(() => {});
    } catch {
    } finally {
      reporting = false;
    }
  };

  const describe = (value: unknown): string => {
    if (typeof value === "string") return value;
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  };

  const onError = (event: ErrorEvent) => {
    const err = event.error;
    if (err instanceof Error) {
      report(err.name || "Error", err.message || event.message, err.stack ?? "");
      return;
    }
    if (!event.message) return;
    report(
      "Error",
      event.message,
      `${event.filename ?? ""}:${event.lineno ?? 0}:${event.colno ?? 0}`,
    );
  };

  const onRejection = (event: PromiseRejectionEvent) => {
    const reason = event.reason;
    if (reason instanceof Error) {
      report(
        reason.name || "UnhandledRejection",
        reason.message || "(no message)",
        reason.stack ?? "",
      );
      return;
    }
    report("UnhandledRejection", describe(reason) || "(no message)", "");
  };

  const onResourceError = (event: Event) => {
    if (event instanceof ErrorEvent) return;
    const t = event.target;
    if (!(t instanceof Element)) return;
    const el = t as HTMLImageElement & HTMLScriptElement & HTMLLinkElement;
    const src = el.currentSrc || el.src || el.href || "";
    if (!src) return;
    report("ResourceError", `${t.tagName.toLowerCase()} failed to load: ${src}`.slice(0, 500), "");
  };

  const origError = console.error.bind(console);
  const origWarn = console.warn.bind(console);
  console.error = (...args: unknown[]) => {
    origError(...args);
    report("ConsoleError", args.map(describe).join(" ").slice(0, 500), "");
  };
  console.warn = (...args: unknown[]) => {
    origWarn(...args);
    report("ConsoleWarning", args.map(describe).join(" ").slice(0, 500), "");
  };

  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  window.addEventListener("error", onResourceError, true);
  return () => {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
    window.removeEventListener("error", onResourceError, true);
    console.error = origError;
    console.warn = origWarn;
  };
}

let appHydrated = false;

export default function App() {
  const [queryClient] = useState(() => new QueryClient(QUERY_CLIENT_CONFIG));
  useRoutePageView();
  useSessionChangeRevalidation();
  const rootSid = (useRouteLoaderData("root") as { sid?: string | null } | undefined)?.sid;
  useEffect(() => noteRootSid(rootSid), [rootSid]);
  useEffect(() => {
    appHydrated = true;
    document.documentElement.removeAttribute("data-nav-loading");
    if (import.meta.env.DEV) {
      import("@/features/lib/dev/dev-kit").then((m) => m.installDevKit());
    }
    return installClientErrorReporter();
  }, []);
  return (
    <QueryClientProvider client={queryClient}>
      <ChromeAuthBridge>
        <ChromeNavBridge>
          <RoutePending />
          <Outlet />
          <EmbedBridge />
        </ChromeNavBridge>
      </ChromeAuthBridge>
    </QueryClientProvider>
  );
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  const isRouteError = isRouteErrorResponse(error);
  const routeStatus = isRouteError ? error.status : 0;
  useNotFoundPageView(routeStatus === 404);

  let name = "Error";
  let message = "An unexpected error occurred.";
  let stack = "";
  if (error instanceof Error) {
    name = error.name || "Error";
    message = error.message || message;
    stack = error.stack || "";
  } else if (typeof error === "string") {
    message = error;
  } else if (error) {
    try {
      message = JSON.stringify(error);
    } catch {
      message = String(error);
    }
  }

  useEffect(() => {
    document.documentElement.removeAttribute("data-nav-loading");
    if (isRouteError) {
      if (routeStatus === 404 && appHydrated) {
        try {
          void fetch("/internal/page-not-found", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              path: window.location.pathname + window.location.search,
              referrer: document.referrer,
            }),
            keepalive: true,
          }).catch(() => {});
        } catch {
        }
      }
      return;
    }
    try {
      void fetch(CLIENT_ERROR_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          message,
          name,
          stack,
          url: window.location.href,
          ua: navigator.userAgent,
          ts: new Date().toISOString(),
        }),
        keepalive: true,
      }).catch(() => {});
    } catch {
    }
  }, [isRouteError, routeStatus, name, message, stack]);

  return (
    <div lang="en">
      {isRouteError ? <RouteErrorView error={error} /> : <StatusPage status={500} />}
    </div>
  );
}

function RouteErrorView({
  error,
}: {
  error: { status: number; statusText?: string; data?: unknown };
}) {
  if (error.status === 404) return <NotFoundPage />;
  return <StatusPage status={error.status} />;
}
