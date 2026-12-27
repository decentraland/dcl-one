// The permissions an account can have given Decentraland's contracts: to spend its MANA, or to move its items. Each purchase,
// offer, sale or rental asks for its own; the settings page reads which are on, and turns them off.
import { queryOptions } from "@tanstack/react-query";

import { AuthorizationKind, getAuthorizationStatus, getManaSpendingAuthorization, readAllowance, type ShopAuthorization } from "@dcl/one-ui/apps/shop/checkout/lib/authorizations";
import type { ShopServices } from "@dcl/one-ui/apps/shop/checkout-services";
import { LAND_NETWORKS } from "@shop/land/contracts";
import type { ChainId } from "@shop/model/chain";
import { createLimiter } from "../../creators/limiter";
import { chainContracts, replacedCreditsManagers } from "./chain/contracts";

/** What the contract does with it. The `old-` ones serve only what was signed for a contract no longer used. */
export type PermissionUse = "store" | "market" | "old-market" | "original-market" | "old-offers" | "credits" | "rent" | "name" | "sell" | "old-sell" | "original-sell" | "rent-out";

export type Permission = ShopAuthorization & { id: string; use: PermissionUse };

/** Every contract the Shop has asked to spend MANA, on Ethereum and on Polygon. */
export function manaPermissions(eth: ChainId, pol: ChainId): Permission[] {
  const out: Permission[] = [];
  const add = (use: PermissionUse, chainId: ChainId, spender: string | undefined) => {
    if (spender) out.push({ ...getManaSpendingAuthorization(chainId, spender), id: `mana:${chainId}:${spender.toLowerCase()}`, use });
  };
  for (const chainId of [pol, eth]) {
    const book = chainContracts(chainId);
    add("store", chainId, book?.collectionStore?.address);
    book?.offChainMarketplaces.forEach((m, i) => add(i === 0 ? "market" : "old-market", chainId, m.address));
    add("credits", chainId, book?.creditsManager?.address);
    add("original-market", chainId, book?.legacyMarketplace?.address);
    add("old-offers", chainId, book?.bids?.address);
    add("rent", chainId, book?.rentals?.address);
    add("name", chainId, LAND_NETWORKS[chainId]?.nameController);
  }
  for (const manager of replacedCreditsManagers(pol)) add("credits", pol, manager.address);
  return out;
}

const items = (use: PermissionUse, chainId: ChainId, contract: string, operator: string): Permission => ({
  id: `items:${chainId}:${contract}:${operator.toLowerCase()}`,
  kind: AuthorizationKind.Approval,
  contractAddress: contract,
  spenderAddress: operator.toLowerCase(),
  chainId,
  use,
});

/** The marketplaces' permission over each of `collections`, once each, and the Rentals contract's over LAND and Estates. */
export function itemPermissions(eth: ChainId, collections: { contract?: string; chainId?: number }[]): Permission[] {
  const out = new Map<string, Permission>();
  for (const { contract, chainId } of collections) {
    if (!contract || typeof chainId !== "number") continue;
    const book = chainContracts(chainId);
    const add = (use: PermissionUse, operator: string) => {
      const one = items(use, chainId, contract.toLowerCase(), operator);
      out.set(one.id, one);
    };
    book?.offChainMarketplaces.forEach((m, i) => add(i === 0 ? "sell" : "old-sell", m.address));
    // Its listings can stay open for years.
    if (book?.legacyMarketplace) add("original-sell", book.legacyMarketplace.address);
  }
  const land = LAND_NETWORKS[eth];
  if (land) for (const contract of [land.land, land.estate]) out.set(`rent-out:${contract}`, items("rent-out", eth, contract, land.rentals));
  return [...out.values()];
}

/** An account of many collections asks the chain about each, for each marketplace: a few at a time. */
const oneCheck = createLimiter(10);

/** Whether a permission is on, and for how much MANA; null for a permission over items. */
export type PermissionState = { on: boolean; amount: bigint | null };

export const permissionKeys = { state: (account: string, id: string) => ["private", account, "shop-permission", id] as const };

async function readPermission(permission: Permission, account: string, reader: ShopServices["reader"], signal: AbortSignal): Promise<PermissionState> {
  if (permission.kind !== AuthorizationKind.Allowance) return { on: await getAuthorizationStatus(permission, account, undefined, reader), amount: null };
  const amount = await readAllowance(permission, account, reader, signal);
  return { on: amount > 0n, amount };
}

/** Read from the chain each time the page opens: a purchase or another tab may have changed it since. */
export const permissionQuery = (permission: Permission, account: string, reader: ShopServices["reader"]) =>
  queryOptions({
    queryKey: permissionKeys.state(account, permission.id),
    queryFn: ({ signal }) => oneCheck(() => readPermission(permission, account, reader, signal), signal),
    staleTime: 0,
  });
