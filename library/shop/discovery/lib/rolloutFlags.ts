// from: shop@3a322cf9:app/src/lib/featureFlags.ts (getIsFeatureEnabled), shop@94584a5c:app/src/hooks/useCreatorSalesEnabled.ts
// The Shop's rollout switches: Decentraland's feature-flags file read under upstream's keys (`${app}-${feature}` in
// `dapps.json`, so turning one on turns it on in both Shops), and how a host's own declarations combine with it. A
// flag is off until the file says `true`. Reading the file goes through the transport a host passes; holding the
// answer (its age, the retry and backoff, a primed answer, late answers, the hooks) is the host's
// (library/ui/apps/shop/remote-flags.ts).

export const FLAGS_SERVICE = "https://feature-flags.decentraland.org";
export const FLAGS_APP = "dapps";

export const REMOTE_FLAG = {
  suggestedForYou: "shop-suggested-for-you",
  creatorSales: "shop-creator-sales",
  /**
   * The Marketplace inside the Shop: resales, bids, LAND, NAME resale, listing and selling, an item's owners and
   * sales, favorites lists. Shown only with this on AND a web3 wallet session (market/access.tsx). That only decides
   * what is drawn: the lock is the node's shop service reading the same key and refusing those calls while it is
   * off, so the flag is turned on only where the node does.
   */
  marketplaceFeatures: "shop-marketplace-features",
  myStore: "shop-my-store",
  /**
   * Not the Shop's: Sites' Places page reads it from the same `dapps` file (sites@production discover.flags.ts
   * useLiveMinUsers). While on, its variant's payload is the head count a scene needs for Live Now.
   */
  placesLiveMinUsers: "places-live-min-user",
  /**
   * Buying with Polygon MANA in the in-world Shop (/play): its purchase dialog lets a self-custody buyer pick Credits
   * or MANA for one item. Off, the in-world Shop buys with Credits only. Only the /play shell reads it
   * (play/shell/shop/purchase.ts); a host may declare it (`manaInWorld`).
   */
  manaInWorld: "shop-mana-in-world",
  nameEthereumMana: "shop-name-ethereum-mana-in-world",
  /**
   * Credits and MANA paying one item together (the MANA option's split, payment/present.ts): offered only with this on
   * AND an offer the node marks `splittable`, read per page render (never a module switch), with no host declaration.
   * The lock is the node's credits service reading the same key: off, it refuses a Credits part on both authorize
   * routes and marks no offer `splittable`, so the flag is turned on only where the node does.
   */
  creditsManaSplit: "shop-credits-mana-split",
  creditsManaCartSplit: "shop-credits-mana-cart-split",
  /**
   * Not the Shop's own: the Builder and Sites' creators preview read the same `dapps` key. On, the item page asks the
   * wearable-preview iframe for its Unity renderer (`unity`, `mode=marketplace`) where pickRenderer allows the full
   * renderer; off, on a lighter device, or when Unity fails to load, the iframe draws with Babylon.
   */
  unityWearablePreview: "unity-wearable-preview",
  bevyAvatarPreview: "shop-bevy-avatar-preview",
} as const;

export type RemoteFlag = (typeof REMOTE_FLAG)[keyof typeof REMOTE_FLAG];

export type RemoteFlagsAnswer = { flags: Record<string, boolean>; variants: Record<string, string> };

export function parseRemoteFlags(body: unknown): RemoteFlagsAnswer {
  const file = (body && typeof body === "object" ? body : {}) as {
    flags?: Record<string, unknown> | null;
    variants?: Record<string, { enabled?: unknown; payload?: { value?: unknown } | null } | null> | null;
  };
  const flags: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(file.flags ?? {})) flags[key] = value === true;
  const variants: Record<string, string> = {};
  for (const [key, variant] of Object.entries(file.variants ?? {})) {
    const value = variant?.payload?.value;
    if (variant?.enabled === true && typeof value === "string") variants[key] = value;
  }
  return { flags, variants };
}

export type FlagsTransport = (url: string, init: { signal?: AbortSignal }) => Promise<{ status: number; body: string }>;

export async function readFlagsFile(service: string, transport: FlagsTransport, signal?: AbortSignal, app: string = FLAGS_APP): Promise<RemoteFlagsAnswer> {
  const res = await transport(`${service}/${app}.json`, { signal });
  if (res.status < 200 || res.status >= 300) throw new Error(`feature flags: HTTP ${res.status}`);
  return parseRemoteFlags(JSON.parse(res.body));
}

export function remoteFlagOn(answer: Pick<RemoteFlagsAnswer, "flags"> | null | undefined, flag: RemoteFlag): boolean {
  return answer?.flags[`${FLAGS_APP}-${flag}`] === true;
}

export function remoteFlagVariantIn(answer: Pick<RemoteFlagsAnswer, "variants"> | null | undefined, flag: RemoteFlag): string | null {
  return answer?.variants[`${FLAGS_APP}-${flag}`] ?? null;
}

export type ShopFlags = {
  creatorSales: boolean;
};

export type HostShopFlags = Partial<ShopFlags> & { marketplaceFeatures?: boolean; myStore?: boolean; manaInWorld?: boolean };

export function declaredOr(declared: HostShopFlags, key: keyof HostShopFlags, remote: boolean | null): boolean | null {
  const value = declared[key];
  return typeof value === "boolean" ? value : remote;
}

export function resolveShopFlags(declared: HostShopFlags, remote: (flag: RemoteFlag) => boolean): ShopFlags {
  return { creatorSales: declaredOr(declared, "creatorSales", remote(REMOTE_FLAG.creatorSales)) === true };
}
