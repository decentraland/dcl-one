// The permissions an account can have given Decentraland's contracts: to spend its MANA, or to move its items. Each purchase,
// offer, sale or rental asks for its own; the settings page reads which are on, and turns them off.
import { queryOptions, type QueryClient } from "@tanstack/react-query";

import { AuthorizationKind, getAuthorizationStatus, getManaSpendingAuthorization, openGrantsOf, readAllowance, settleOpenGrants, type ShopAuthorization } from "@dcl/one-ui/apps/shop/checkout/lib/authorizations";
import { defaultSleep, minedThrough, shopChainReader } from "@dcl/one-ui/apps/shop/checkout/chain/rpc";
import type { ShopServices } from "@dcl/one-ui/apps/shop/checkout-services";
import { LAND_NETWORKS } from "@shop/land/contracts";
import { fetchCollection } from "@shop/discovery/api";
import { orderMarketplaces } from "@shop/market/lib/contracts";
import { type ChainId, isPolygon } from "@shop/model/chain";
import { ContractName, getContract } from "../../creators/chain/contracts";
import { createLimiter } from "../../creators/limiter";
import { withDeadline } from "../../request-deadline";
import { shopReads } from "../reads";
import { chainContracts, replacedCreditsManagers } from "./chain/contracts";
import { forgetSentPermission, permissionBlock, permissionSendEnded, raisePermissionBlock, sentPermission } from "./permissionSends";

/** What the contract does with it. The `old-` ones serve only what was signed for a contract no longer used. */
export type PermissionUse = "store" | "market" | "old-market" | "original-market" | "first-market" | "publish" | "publish-linked" | "old-offers" | "credits" | "rent" | "name" | "sell" | "old-sell" | "original-sell" | "first-sell" | "rent-out";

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
    orderMarketplaces(chainId).forEach((address, i) => add(i === 0 ? "original-market" : "first-market", chainId, address));
    add("old-offers", chainId, book?.bids?.address);
    add("rent", chainId, book?.rentals?.address);
    add("name", chainId, LAND_NETWORKS[chainId]?.nameController);
  }
  for (const manager of replacedCreditsManagers(pol)) add("credits", pol, manager.address);
  add("publish", pol, getContract(ContractName.CollectionManager, pol).address);
  add("publish-linked", pol, getContract(ContractName.ThirdPartyRegistry, pol).address);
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
  const land = LAND_NETWORKS[eth];
  // These are the same for every account, so one that holds none now is told of a permission it gave when it did.
  const property = land ? [land.land, land.estate, land.nameRegistrar].map((contract) => ({ contract, chainId: eth })) : [];
  for (const { contract, chainId } of [...collections, ...property]) {
    if (!contract || typeof chainId !== "number") continue;
    const book = chainContracts(chainId);
    const add = (use: PermissionUse, operator: string) => {
      const one = items(use, chainId, contract.toLowerCase(), operator);
      out.set(one.id, one);
    };
    book?.offChainMarketplaces.forEach((m, i) => add(i === 0 ? "sell" : "old-sell", m.address));
    // Their listings can stay open for years.
    orderMarketplaces(chainId).forEach((address, i) => add(i === 0 ? "original-sell" : "first-sell", address));
  }
  if (land) for (const contract of [land.land, land.estate]) out.set(`rent-out:${contract}`, items("rent-out", eth, contract, land.rentals));
  return [...out.values()];
}

/** An account of many collections asks the chain about each, for each marketplace: a few at a time. */
const oneCheck = createLimiter(10);
/** A read that stalls gives its turn to the next. */
const READ_MS = 15_000;
/** How often, and how far apart, the state after a transaction is asked for: the node that answers can be a few blocks behind. */
const TRIES = 4;
const RETRY_MS = 1_000;

/** Whether a permission is on, and for how much MANA; null for a permission over items. */
export type PermissionState = { on: boolean; amount: bigint | null };

export const permissionKeys = {
  state: (account: string, id: string) => ["private", account, "shop-permission", id] as const,
  sent: (account: string, id: string) => ["private", account, "shop-permission-sent", id] as const,
};

async function askChain(permission: Permission, account: string, reader: ShopServices["reader"], signal: AbortSignal): Promise<PermissionState> {
  if (permission.kind !== AuthorizationKind.Allowance) return { on: await getAuthorizationStatus(permission, account, undefined, reader, signal), amount: null };
  const amount = await readAllowance(permission, account, reader, signal);
  return { on: amount > 0n, amount };
}

/**
 * What the chain says as of its newest block, and which one that was. Never one before `floor`: a node that doesn't have
 * that block yet is asked again, where "latest" there is what was true before the transaction.
 */
async function askFrom(floor: bigint, permission: Permission, account: string, reader: ShopServices["reader"], signal: AbortSignal): Promise<{ state: PermissionState; block: bigint }> {
  for (let tries = 1; ; tries++) {
    try {
      if (!reader?.blockNumber || !reader.callAt) throw new Error("This reader can't read as of a block");
      const block = await reader.blockNumber(permission.chainId, signal);
      if (block < floor) throw new Error("The node that answered is behind");
      return { state: await askChain(permission, account, { ...reader, call: (chain, to, data, within) => reader.callAt!(chain, to, data, block, within) }, signal), block };
    } catch (e) {
      if (tries === TRIES) throw e;
      await defaultSleep(RETRY_MS, signal);
    }
  }
}

async function readPermission(permission: Permission, account: string, reader: ShopServices["reader"], signal?: AbortSignal): Promise<PermissionState> {
  const sent = sentPermission(account, permission.id);
  const floor = permissionBlock(account, permission.id);
  // With nothing sent from here, "latest" will do: an account of many collections asks about each.
  if (!sent && floor === 0n) return withDeadline((within) => askChain(permission, account, reader, within), READ_MS, signal);
  const { state, block } = await withDeadline((within) => askFrom(floor, permission, account, reader, within), READ_MS, signal);
  // Off, whatever was sent for it before this read no longer matters. One sent since may be for a later permission.
  if (!state.on && sent) {
    raisePermissionBlock(account, permission.id, block);
    forgetSentPermission(account, permission.id, sent.hash);
  }
  return state;
}

/** Read from the chain each time the page opens: a purchase or another tab may have changed it since. */
export const permissionQuery = (permission: Permission, account: string, reader: ShopServices["reader"]) =>
  queryOptions({
    queryKey: permissionKeys.state(account, permission.id),
    queryFn: ({ signal }) => oneCheck(() => readPermission(permission, account, reader, signal), signal),
    staleTime: 0,
    // Back in the window, only one that was on: another tab may have turned it off. An account of many collections would
    // ask about each again whenever its wallet's window closes.
    refetchOnWindowFocus: ({ state }) => !!state.data?.on,
  });

/**
 * What the chain says now, for a decision about sending: read ahead of the page's own checks, and never what they read
 * before. Null when it can't be read; offline too, where a query would wait for the connection.
 */
export async function readPermissionNow(client: QueryClient, permission: Permission, account: string, reader: ShopServices["reader"]): Promise<PermissionState | null> {
  const { queryKey } = permissionQuery(permission, account, reader);
  // An older read that answers later would undo this one.
  await client.cancelQueries({ queryKey });
  const state = await readPermission(permission, account, reader).catch(() => null);
  if (state) client.setQueryData(queryKey, state);
  return state;
}

/**
 * The hash of the transaction this browser sent to turn the permission off, until the chain says how it ended and the
 * permission was read after that; null when there is none.
 */
export const permissionSentQuery = (permission: Permission, account: string, reader: ShopServices["reader"]) =>
  queryOptions({
    queryKey: permissionKeys.sent(account, permission.id),
    queryFn: async ({ client, signal }): Promise<string | null> => {
      const sent = sentPermission(account, permission.id);
      if (!sent) return null;
      const ended = await withDeadline((within) => permissionSendEnded(account, permission.id, sent, permission.chainId, reader, within), READ_MS, signal).catch(() => null);
      if (!ended) return sent.hash;
      if (ended.block !== null) raisePermissionBlock(account, permission.id, ended.block);
      if (!(await readPermissionNow(client, permission, account, reader))) return sent.hash;
      forgetSentPermission(account, permission.id, sent.hash);
      // Another tab may have sent a later one while the permission was read.
      return sentPermission(account, permission.id)?.hash ?? null;
    },
    staleTime: 0,
    refetchInterval: ({ state }) => (state.data ? 10_000 : false),
  });

/** By permission, the requests to turn it on that may still land. */
export type OpenGrants = Record<string, readonly string[]>;

/**
 * The permissions of `all` that an earlier request may still turn on, whatever they are now. Asked for again while there is
 * one, and it is left out only once the permission was read after it ended.
 */
export const openGrantsQuery = (all: readonly Permission[], account: string, reader: ShopServices["reader"]) => {
  const queryKey = ["private", account, "shop-permission-grants", all.length] as const;
  return queryOptions({
    queryKey,
    queryFn: async ({ client }): Promise<OpenGrants> => {
      const before = client.getQueryData<OpenGrants>(queryKey) ?? {};
      const found = await Promise.all(
        all
          .filter(({ chainId }) => isPolygon(chainId))
          .map(async (permission): Promise<[string, readonly string[]]> => {
            const open = openGrantsOf(permission, account);
            const known = open.length > 0 ? open : (before[permission.id] ?? []);
            if (known.length === 0) return [permission.id, []];
            if (open.length > 0) await settleOpenGrants(permission, account, reader).catch(() => {});
            const left = openGrantsOf(permission, account);
            if (left.length > 0) {
              // On or off is read again too: the one that may still land is what changes it.
              await readPermissionNow(client, permission, account, reader).catch(() => {});
              return [permission.id, left];
            }
            // Never what a node says that is from before it ended.
            const head = await (reader ?? shopChainReader()).blockNumber?.(permission.chainId).catch(() => null);
            const mined = minedThrough(permission.chainId) ?? 0n;
            raisePermissionBlock(account, permission.id, head && head > mined ? head : mined);
            return [permission.id, (await readPermissionNow(client, permission, account, reader)) ? [] : known];
          }),
      );
      return Object.fromEntries(found.filter(([, open]) => open.length > 0));
    },
    staleTime: 0,
    // More collections found: what was known of this account stays while they are looked at too.
    placeholderData: (known: OpenGrants | undefined, from) => (from?.queryKey[1] === account ? known : undefined),
    refetchInterval: ({ state }) => (state.data && Object.keys(state.data).length > 0 ? 15_000 : false),
  });
};

/** What a collection is called. */
export const collectionNameQuery = (contract: string) =>
  queryOptions({
    queryKey: ["shop-collection-name", contract],
    queryFn: async ({ signal }) => (await fetchCollection(contract, shopReads(signal)))?.name || null,
    staleTime: 5 * 60_000,
  });
