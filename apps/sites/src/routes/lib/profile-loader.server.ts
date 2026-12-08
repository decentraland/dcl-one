import { dehydrate, QueryClient, type DehydratedState } from "@tanstack/react-query";
import { data, redirect, type RouterContextProvider } from "react-router";

import { QUERY_CLIENT_CONFIG } from "@/core/lib/query/defaults";
import { sidLoader } from "@/core/lib/telemetry/session";
import { readWallet } from "@/data/lib/auth/wallet-cookie";
import { normalizeAddress, type ProfileVM } from "@/data/lib/catalyst/social/profile";
import { knownDappsFlags } from "@/data/lib/feature-flags.server";
import { profileFlagsFrom } from "@/data/lib/profile/flags";
import {
  assetsQuery,
  badgesQuery,
  canReadProfile,
  profileKeys,
  creationsQuery,
  DEFAULT_CREATIONS_CATEGORY,
  photosQuery,
  placesQuery,
  profileQuery,
} from "@/data/lib/profile/queries";
import { isRouteFatal, type ProfileErrorReason } from "@/features/profile/errors";
import { isOwnProfile, profileHref, readProfileTab, type ProfileTab } from "@/features/profile/tabs";
import { faceUrl } from "@/features/social/community/view";

import { oneLine } from "./social-meta";

export type ProfileLoaderData = {
  sid: string;
  address: string;
  own: boolean;
  dehydratedState: DehydratedState;
  card: ProfileCard;
};

export type ProfileCard = { name?: string; description?: string; image?: string };

export function profileCard(profile: ProfileVM | null): ProfileCard {
  if (!profile) return {};
  const name = profile.name.trim();
  const named = name && name !== profile.address;
  return {
    name: named ? (profile.hasClaimedName ? name : `${name}#${profile.address.slice(-4)}`) : undefined,
    description: oneLine(profile.bio),
    image: faceUrl(profile.avatarUrl),
  };
}

export type ProfileErrorData = { address: string; reason: ProfileErrorReason };

function keepQuery(path: string, url: URL): string {
  const query = new URLSearchParams(url.search);
  query.delete("tab");
  query.delete("own");
  const rest = query.toString();
  return rest ? `${path}?${rest}` : path;
}

export const OPTIONAL_READS_BUDGET_MS = 1500;

export function withinBudget(work: Promise<unknown> | undefined, ms: number): Promise<void> {
  if (!work) return Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return Promise.race([work.then(() => undefined), budget]).finally(() => clearTimeout(timer));
}

function prefetchTab(client: QueryClient, address: string, tab: ProfileTab) {
  switch (tab) {
    case "overview":
      return client.prefetchQuery(badgesQuery(address));
    case "creations":
      return client.prefetchInfiniteQuery(creationsQuery(address, DEFAULT_CREATIONS_CATEGORY));
    case "places":
      return client.prefetchQuery(placesQuery(address));
    case "photos":
      return client.prefetchInfiniteQuery(photosQuery(address));
    case "assets":
      return client.prefetchInfiniteQuery(assetsQuery(address, null));
    default:
      return undefined;
  }
}

export async function profileLoader(
  request: Request,
  context: Readonly<RouterContextProvider>,
  params: { address?: string; tab?: string },
): Promise<ReturnType<ReturnType<typeof sidLoader>["wrap"]>> {
  const url = new URL(request.url);
  const raw = params.address ?? "";
  const address = normalizeAddress(raw);
  if (!canReadProfile(address)) {
    throw data({ address: raw, reason: "not-found" } satisfies ProfileErrorData, { status: 404 });
  }

  const session = sidLoader(request, context);
  // The wallet cookie every sign-in method sets (the root loader reads the same one); the verified
  // cookie only exists after a thirdweb sign-in.
  const own = isOwnProfile(address, readWallet(request));

  const readFlags = own ? await knownDappsFlags() : null;
  const flags = readFlags === null ? null : profileFlagsFrom(readFlags);
  const tabOptions = { referral: own && flags?.referral !== false };

  const legacyTab = url.searchParams.get("tab");
  if (legacyTab !== null || url.searchParams.has("own")) {
    throw redirect(
      keepQuery(profileHref(address, readProfileTab(legacyTab ?? "", own, tabOptions) ?? "overview"), url),
    );
  }
  const tab = readProfileTab(params.tab, own, tabOptions);
  if (tab === null) throw redirect(keepQuery(profileHref(address), url));
  const canonical = profileHref(address, tab);
  if (url.pathname !== canonical) throw redirect(keepQuery(canonical, url));

  request.signal.throwIfAborted();
  const client = new QueryClient(QUERY_CLIENT_CONFIG);
  if (flags) client.setQueryData(profileKeys.flags(), flags);
  const cancel = () => void client.cancelQueries();
  request.signal.addEventListener("abort", cancel, { once: true });
  const profileRead = client.fetchQuery(profileQuery(address));
  const optional = prefetchTab(client, address, tab);
  let profile: ProfileVM | null;
  try {
    profile = await profileRead;
    if (profile !== null || tab !== "overview") await withinBudget(optional, OPTIONAL_READS_BUDGET_MS);
  } catch (error) {
    client.clear();
    if (!isRouteFatal(error)) throw error;
    throw data({ address, reason: "unavailable" } satisfies ProfileErrorData, { status: 503 });
  } finally {
    request.signal.removeEventListener("abort", cancel);
  }
  if (profile === null) client.removeQueries({ queryKey: profileKeys.badges(address) });
  const dehydratedState = dehydrate(client);
  client.clear();

  return session.wrap({ sid: session.sid, address, own, dehydratedState, card: profileCard(profile) } satisfies ProfileLoaderData);
}

export function ownProfileRedirect(request: Request, tab?: string): never {
  const url = new URL(request.url);
  const wallet = readWallet(request);
  if (!wallet) {
    throw redirect(`/auth/login?redirectTo=${encodeURIComponent(url.pathname + url.search)}`);
  }
  const requested = tab ?? url.searchParams.get("tab") ?? undefined;
  throw redirect(
    keepQuery(profileHref(wallet, readProfileTab(requested, true, { referral: true }) ?? "overview"), url),
  );
}

export function legacyAccountsRedirect(request: Request, params: { address?: string; tab?: string }): never {
  const url = new URL(request.url);
  const path = `${profileHref(params.address ?? "")}${params.tab ? `/${encodeURIComponent(params.tab.toLowerCase())}` : ""}`;
  throw redirect(keepQuery(path, url));
}
