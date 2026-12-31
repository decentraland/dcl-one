// from: shop@94584a5c:app/src/lib/manage-cache.ts
// Optimistically patch every cache that renders an owned token's sale state the moment a manage action
// confirms (list, reprice, remove, transfer), without waiting for the feed's eventually-consistent view.
// Invalidation still runs beside it for the authoritative answer. One change from upstream: a token's
// listing is a resale, so the patch carries the signed MANA price, never a credit price.

import { hashKey, type QueryClient, type QueryKey } from "@tanstack/react-query";

import type { NftResult } from "@catalyst-api/market/NftResult";
import { ITEMS_PAGE_SIZE } from "@shop/discovery/lib/itemsGrid";
import { isMyLand, myLandKey } from "@shop/land/my-land";
import type { ListingPrice, MyAsset, MyAssetsCategory } from "@shop/market/lib/api";

import { confirmGone, confirmListed, forgetBought, forgetConfirmed } from "../../market/lib/confirmed-sales";

/** `category`: the token's, which tells which list it joins when no list read so far holds it. */
export type ManageTarget = { address?: string; contractAddress: string; tokenId?: string; category?: string; chainId?: number };

/** listed: on sale at `price` (a fresh listing or a new price); removed: delisted; gone: transferred away. */
export type ManagePatch = { kind: "listed"; price: ListingPrice; tradeId?: string } | { kind: "removed" } | { kind: "gone" };

type MyAssetsPage = { items: MyAsset[]; total: number };
type MyLandPage = { results: NftResult[]; total: number };
type SecondarySaleMap = Record<string, { price: ListingPrice; tradeId: string }>;

/** One of the account's lists of items: those of a category, with a status, filtered by the rest. Each page adds its number. */
export const myAssetsKey = (address: string, category: MyAssetsCategory, status: "all" | "on_sale" | "not_for_sale", ...filters: unknown[]): QueryKey => ["my-assets", address, category, status, ...filters];

function applyToAsset(asset: MyAsset, patch: ManagePatch): MyAsset {
  if (patch.kind === "listed") {
    return {
      ...asset,
      isOnSale: true,
      listing: { tradeId: patch.tradeId ?? asset.listing?.tradeId ?? null, orderId: asset.listing?.orderId ?? "", price: patch.price },
    };
  }
  return { ...asset, isOnSale: false, listing: undefined };
}

const same = (a: { contractAddress: string; tokenId: string }, contractAddress: string, tokenId: string) => a.contractAddress.toLowerCase() === contractAddress.toLowerCase() && a.tokenId === tokenId;

/**
 * Whether the list goes on after a page with `rows`. When a token leaves such a list, the first row of the next page moves onto
 * this one, and no page shows it until this one is read again.
 */
const goesOn = (queryKey: QueryKey, rows: number, total: number) => Number(queryKey.at(-1)) * ITEMS_PAGE_SIZE + rows < total;

/**
 * The same over My items › LAND, whose rows are the node's own: a new listing is read from it, as it holds it by then. A list
 * without the token isn't written to. One that was being read is read again from here, as that answer may be from before the
 * change, one to be read again still is, and so is the page on screen when one that is gone moves another LAND onto it.
 */
function patchMyLand(qc: QueryClient, { address, contractAddress, tokenId }: ManageTarget & { tokenId: string }, patch: ManagePatch): void {
  const lists = address ? { queryKey: myLandKey(address, "owned") } : { predicate: isMyLand };
  if (patch.kind === "listed") {
    void qc.cancelQueries(lists);
    return void qc.invalidateQueries(lists);
  }
  const is = (row: NftResult) => same(row.nft, contractAddress, tokenId);
  for (const { queryKey, state } of qc.getQueryCache().findAll(lists)) {
    const reading = state.fetchStatus !== "idle";
    if (reading) void qc.cancelQueries({ queryKey, exact: true });
    const page = state.data as MyLandPage | undefined;
    // The LAND it rents is no page of a list.
    const rows = page?.results?.filter(is).length;
    let moved = false;
    if (page?.results && patch.kind === "gone") {
      const [results, total] = [page.results.filter((row) => !is(row)), Math.max(0, page.total - (rows ?? 0))];
      if (rows) qc.setQueryData<MyLandPage>(queryKey, { results, total });
      moved = goesOn(queryKey, results.length, total);
    } else if (page && rows) qc.setQueryData<MyLandPage>(queryKey, { ...page, results: page.results.map((row) => (is(row) ? { ...row, order: null } : row)) });
    if (reading || moved || (rows && state.isInvalidated)) void qc.invalidateQueries({ queryKey, exact: true });
  }
  void qc.invalidateQueries({ ...lists, refetchType: "none" });
}

/**
 * Stops what is being read under `keys`, whose answer may be from before the change. What this returns reads again what is on
 * screen of it. A token the change was written to meanwhile is left as written; a list isn't, as it may have been about to say more.
 */
function stopReads(qc: QueryClient, keys: QueryKey[]): () => void {
  const stopped = keys.flatMap((queryKey) => qc.getQueryCache().findAll({ queryKey, type: "active", predicate: ({ state }) => state.fetchStatus !== "idle" })).map((query) => ({ query, shown: query.state.data }));
  for (const queryKey of keys) void qc.cancelQueries({ queryKey });
  return () => void qc.refetchQueries({ predicate: (query) => stopped.some((one) => one.query === query && (one.shown === query.state.data || query.queryKey[0] === "my-assets")) }, { cancelRefetch: false });
}

/**
 * The same over the account's lists of items. On Sale and Not for Sale hold a token by its state: the list it leaves loses its row,
 * and the one it joins, which can't tell where it goes, is read as if for the first time. The others keep their pages, and are
 * read again the next time they open: the items after one that left moved one place up. The page on screen of a list it leaves
 * is read again at once when that moves another item onto it.
 */
function patchMyAssets(qc: QueryClient, { address, contractAddress, tokenId, category }: ManageTarget & { tokenId: string }, patch: ManagePatch): void {
  const lists = address ? ["my-assets", address] : ["my-assets"];
  const is = (asset: MyAsset) => same(asset, contractAddress, tokenId);
  const [leaves, joins] = { listed: ["not_for_sale", "on_sale"], removed: ["on_sale", "not_for_sale"], gone: [] }[patch.kind];
  const holding = new Set<string>();
  const listOf = (queryKey: QueryKey) => hashKey(queryKey.slice(0, -1));
  for (const { queryKey, state } of qc.getQueryCache().findAll({ queryKey: lists })) {
    const page = state.data as MyAssetsPage | undefined;
    if (!page?.items) continue;
    const rows = page.items.filter(is);
    const out = patch.kind === "gone" || queryKey[3] === leaves;
    const items = out ? page.items.filter((a) => !is(a)) : page.items.map((a) => (is(a) ? applyToAsset(a, patch) : a));
    const total = out ? Math.max(0, page.total - rows.length) : page.total;
    if (rows[0]) {
      category = rows[0].category;
      holding.add(listOf(queryKey));
      qc.setQueryData<MyAssetsPage>(queryKey, { items, total });
    }
    // One that already lacked an item is too: what is written to it hides that it couldn't be read again.
    if ((out || items.length < ITEMS_PAGE_SIZE) && goesOn(queryKey, items.length, total)) void qc.refetchQueries({ queryKey, exact: true, type: "active" });
  }
  void qc.invalidateQueries({ queryKey: lists, refetchType: "none" });
  if (joins) void qc.resetQueries({ queryKey: lists, predicate: ({ queryKey }) => queryKey[3] === joins && (!category || queryKey[2] === category) && !holding.has(listOf(queryKey)) });
}

/**
 * Reads again what `patchManageCaches` writes, without writing to it: for a change that isn't known for sure, which a
 * patch would show as done.
 */
export function invalidateManageCaches(qc: QueryClient, { address, contractAddress, tokenId }: ManageTarget): void {
  if (!contractAddress || !tokenId) return;
  void qc.invalidateQueries({ queryKey: ["owned-token", contractAddress, tokenId] });
  void qc.invalidateQueries({ queryKey: address ? ["my-assets", address] : ["my-assets"] });
  void qc.invalidateQueries(address ? { queryKey: myLandKey(address, "owned") } : { predicate: isMyLand });
  void qc.invalidateQueries({ queryKey: ["secondary-sale-state"] });
}

/**
 * Upstream `patchManageCaches`, over the owned-token, my-assets, My items' LAND and secondary-sale-state query keys. The
 * token's page has a cache of its own: it shows the change from what `confirmed-sales` holds.
 */
export function patchManageCaches(qc: QueryClient, target: ManageTarget, patch: ManagePatch): void {
  const { address, contractAddress, tokenId, category, chainId } = target;
  if (!contractAddress || !tokenId) return;
  const token = { contractAddress, tokenId, chainId };
  forgetBought(token, address);
  if (patch.kind === "gone" && address) {
    // Its address can be another chain's too: without one only the lists are written.
    if (chainId === undefined) forgetConfirmed(token);
    else confirmGone({ ...token, chainId }, address);
  }
  else if (patch.kind === "listed" && patch.price.kind === "mana" && patch.tradeId && address) confirmListed(token, address, patch.price.wei, patch.tradeId);
  else forgetConfirmed(token);
  const key = `${contractAddress.toLowerCase()}-${tokenId}`;
  const gone = patch.kind === "gone";
  const readOn = stopReads(qc, [["owned-token", contractAddress, tokenId], ["secondary-sale-state"], ...(address ? [["my-assets", address]] : [])]);
  patchMyAssets(qc, { address, contractAddress, tokenId, category }, patch);

  qc.setQueriesData<MyAsset | null>({ queryKey: ["owned-token", contractAddress, tokenId] }, (prev) => {
    if (!prev) return prev;
    return gone ? null : applyToAsset(prev, patch);
  });

  patchMyLand(qc, { address, contractAddress, tokenId }, patch);

  qc.setQueriesData<SecondarySaleMap>({ queryKey: ["secondary-sale-state"] }, (prev) => {
    if (!prev) return prev;
    const next = { ...prev };
    if (patch.kind === "listed") next[key] = { price: patch.price, tradeId: patch.tradeId ?? next[key]?.tradeId ?? "" };
    else delete next[key];
    return next;
  });

  readOn();
}
