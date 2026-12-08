// from: shop@94584a5c:app/src/lib/featureFlags.ts (getIsCreatorSalesEnabled, getIsMyStoreEnabled),
//       app/src/hooks/{useSecondarySales,useCreatorSalesEnabled,useMyStoreEnabled}.ts
// Upstream's feature flags stay capabilities (SHOP.md): the UI hides what a node does not offer, and the
// server checks the same capability on every entry. The node's capability report is not served yet, so a
// host declares them (`window.__SHOP_CAPABILITIES__` or `setShopCapabilities`) and the defaults below say
// what the unified Shop offers. Two changes from upstream's defaults: resales are part of the unified Shop
// (MANA only), so they are on; and a capability that is off or unknown hides its control, never enables
// another payment method.

import { marketplaceAccess, marketplaceSession, type MarketplaceAccess } from "@shop/market/access-rule";
import { useShopWallet } from "./wallet-account";
import { useSyncExternalStore } from "react";

import { hostOr, hostShopFlags } from "./flags";
import { REMOTE_FLAG, useRemoteFlagState, useRemoteFlagsAnswer } from "./remote-flags";
import { remoteFlagOn, remoteFlagVariantIn } from "@shop/discovery/lib/rolloutFlags";

export type ShopCapabilities = {
  secondarySales: boolean;
  creatorSales: boolean;
  myStore: boolean;
  myStoreOnly: string[];
};

export const DEFAULT_CAPABILITIES: ShopCapabilities = { secondarySales: true, creatorSales: true, myStore: true, myStoreOnly: [] };

type CapWindow = Window & { __SHOP_CAPABILITIES__?: Partial<ShopCapabilities> };

let declared: Partial<ShopCapabilities> | null = null;
const listeners = new Set<() => void>();
let snapshot: ShopCapabilities | null = null;

export function shopCapabilities(): ShopCapabilities {
  if (snapshot) return snapshot;
  const fromWindow = typeof window !== "undefined" ? (window as CapWindow).__SHOP_CAPABILITIES__ : undefined;
  snapshot = { ...DEFAULT_CAPABILITIES, ...(fromWindow ?? {}), ...(declared ?? {}) };
  return snapshot;
}

export function setShopCapabilities(next: Partial<ShopCapabilities> | null): void {
  declared = next;
  snapshot = null;
  for (const l of listeners) l();
}

export async function getIsCreatorSalesEnabled(): Promise<boolean> {
  return shopCapabilities().creatorSales;
}

export async function getIsMyStoreEnabled(): Promise<boolean> {
  return shopCapabilities().myStore;
}

export function useShopCapabilities(): ShopCapabilities {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    shopCapabilities,
    shopCapabilities,
  );
}

export function myStoreAccess(caps: ShopCapabilities, address: string | null): "on" | "off" {
  if (!caps.myStore) return "off";
  if (caps.myStoreOnly.length === 0) return "on";
  return address && caps.myStoreOnly.some((a) => a.toLowerCase() === address.toLowerCase()) ? "on" : "off";
}

export type MyStoreAccess = "pending" | "on" | "off";

export function parseAddressList(value: string): string[] {
  return [...new Set(value.split(/[\s,]+/).map((a) => a.toLowerCase().trim()).filter((a) => /^0x[0-9a-f]{40}$/.test(a)))];
}

export function myStoreAccessWith(
  flag: boolean | null,
  variant: string | null,
  caps: ShopCapabilities,
  address: string | null,
  resolving: boolean,
): MyStoreAccess {
  if (flag === null) return "pending";
  if (!flag) return "off";
  const only = variant ? parseAddressList(variant) : [];
  if (only.length > 0) {
    if (resolving) return "pending";
    if (!address || !only.includes(address.toLowerCase())) return "off";
  }
  return myStoreAccess(caps, address);
}

export function useMyStoreAccess(address: string | null, resolving: boolean): MyStoreAccess {
  const caps = useShopCapabilities();
  const answer = useRemoteFlagsAnswer();
  const remote = answer ? remoteFlagOn(answer, REMOTE_FLAG.myStore) : null;
  const declared = typeof hostShopFlags().myStore === "boolean";
  return myStoreAccessWith(hostOr("myStore", remote), declared ? null : remoteFlagVariantIn(answer, REMOTE_FLAG.myStore), caps, address, resolving);
}

export function useMarketplaceAccess(): MarketplaceAccess {
  const flag = hostOr("marketplaceFeatures", useRemoteFlagState(REMOTE_FLAG.marketplaceFeatures));
  const wallet = useShopWallet();
  const caps = useShopCapabilities();
  const session = marketplaceSession(wallet.session, wallet.host?.web3Usable !== false);
  return marketplaceAccess(flag, { session, resolving: wallet.resolving }, caps.secondarySales);
}

export function useMarketplace(): boolean {
  return useMarketplaceAccess() === "on";
}
