// The seller's own listing, read again before it is taken down. A cancellation goes to the chain, the contract and the token
// that the answer names, so each of them is checked against the token on screen first: null when it isn't that listing.

import { encodeFunctionData, type Hex, type Log, parseEventLogs } from "viem";
import type { ShopClient } from "@shop/api/shop";
import { type MyAsset, type Order } from "@shop/market/lib/api";
import { LEGACY_MARKETPLACE_ABI, isOrderMarketplace, marketplaceForTrade, orderMarketplaces } from "@shop/market/lib/contracts";
import { sameAddress } from "@shop/model/address";
import { type ChainId, isPolygon } from "@shop/model/chain";
import { listingId } from "../lib/confirmed-sales";
import { bounded, READ_TIMEOUT_MS, type ReceiptLog } from "../lib/tx";
import { readContract } from "../lib/rpc";
import { fetchTrade, TRADE_ASSET, TradeNotFoundError, type Trade } from "../lib/trades";

type ListedToken = { chainId: number; contractAddress: string; tokenId: string };

export const sameToken = (a: { chainId: number; contractAddress: string; tokenId?: string | null }, b: ListedToken): boolean => a.chainId === b.chainId && a.tokenId === b.tokenId && sameAddress(a.contractAddress, b.contractAddress);

/** Which listing a token has. One with no id can't be told from another, so nothing is taken down for it. */
export type ListingRef = { kind: "trade" | "order"; id: string };

/** `dead`: whether this page already saw a listing taken down, by its id, which the index may still list for a while. It has none. */
export function listingOf(token: Pick<MyAsset, "isOnSale" | "listing">, dead: (id: string) => boolean = () => false): ListingRef | null {
  if (!token.isOnSale || !token.listing) return null;
  const { tradeId, orderId } = token.listing;
  if (dead(tradeId || orderId)) return null;
  return tradeId ? { kind: "trade", id: tradeId } : { kind: "order", id: orderId };
}

export const sameListing = (a: ListingRef | null, b: ListingRef | null): boolean => a?.kind === b?.kind && a?.id === b?.id;

/** `seller`'s signed listing `id` of `token`, at one of its chain's marketplaces. */
export async function fetchOwnTrade(id: string, seller: string, token: ListedToken, signal?: AbortSignal): Promise<Trade | null> {
  return verifyOwnTrade(id, seller, token, signal).catch((e: unknown) => {
    // Gone from the node: it was sold, or taken down.
    if (e instanceof TradeNotFoundError) return null;
    throw e;
  });
}

/** Preserve a 404 for callers that distinguish an absent trade from a mismatched response. */
export async function verifyOwnTrade(id: string, seller: string, token: ListedToken, signal?: AbortSignal): Promise<Trade | null> {
  const trade = await fetchTrade(id, signal);
  if (!trade) return null;
  const isIt =
    trade.id === id &&
    sameAddress(trade.signer, seller) &&
    marketplaceForTrade({ contract: trade.contract, chainId: trade.chainId }) !== null &&
    trade.sent.some((asset) => asset.assetType === TRADE_ASSET.ERC721 && sameToken({ ...asset, chainId: trade.chainId }, token));
  return isIt ? trade : null;
}

export type SellerOrder = Pick<Order, "owner" | "id" | "price" | "chainId" | "contractAddress" | "tokenId" | "marketplaceAddress" | "tradeId"> & {
  expiresAt: number | null;
};

export type RecoveryOrder = SellerOrder & { rawExpiry: string; tokenId: string; tradeId: null };

/** The catalogue reads an order's expiry from here on as milliseconds, and below as seconds. */
const MS_FROM = 100_000_000_000n;

/** A refusal identifies a possible order. Only the matching contract read can put it on the removal screen. */
export function recoveryOrder(body: unknown, token: ListedToken & { owner: string }): RecoveryOrder | undefined {
  const hint = (body as { legacyOrder?: Record<string, unknown> } | null)?.legacyOrder;
  if (!hint) return;
  const { marketplaceAddress, orderId, price, expiresAt } = hint;
  if (typeof marketplaceAddress !== "string" || !isOrderMarketplace(token.chainId, marketplaceAddress) ||
      typeof orderId !== "string" || !/^0x[0-9a-f]{64}$/i.test(orderId) || /^0x0+$/i.test(orderId) ||
      typeof price !== "string" || !/^[1-9][0-9]{0,77}$/.test(price) ||
      typeof expiresAt !== "string" || !/^[1-9][0-9]{0,77}$/.test(expiresAt)) return;
  // Above the catalogue's millisecond threshold the UI cannot give a reliable calendar date.
  // Keep the exact contract value for the two live checks and omit the date in this case.
  const seconds = BigInt(expiresAt);
  return {
    id: orderId.toLowerCase(), marketplaceAddress: marketplaceAddress.toLowerCase(),
    chainId: token.chainId, contractAddress: token.contractAddress, tokenId: token.tokenId, owner: token.owner,
    tradeId: null, price, rawExpiry: expiresAt, expiresAt: seconds < MS_FROM ? Number(seconds) * 1000 : null,
  };
}

export class BookCheckFailed extends Error {}

async function readSlot(marketplaceAddress: string, token: ListedToken) {
  const [id, owner, nft, price, expiry] = await bounded(readContract({
    chainId: token.chainId as ChainId,
    address: marketplaceAddress,
    abi: LEGACY_MARKETPLACE_ABI,
    functionName: "orderByAssetId",
    args: [token.contractAddress, BigInt(token.tokenId)],
  }), READ_TIMEOUT_MS) as [string, string, string, bigint, bigint];
  // Match open_for_seller in the Shop. Only an entirely empty slot proves absence.
  if (BigInt(owner) === 0n) {
    if (BigInt(id) || BigInt(nft) || price || expiry) throw new BookCheckFailed();
    return null;
  }
  if (!sameAddress(nft, token.contractAddress) || !BigInt(id) || !price) throw new BookCheckFailed();
  return { id: id.toLowerCase(), owner, price, expiry };
}

/** A known conflict wins immediately, even when a second book outlasts the permission check.
 * Only a complete set of negative reads can clear a replacement. */
export async function otherOrder(token: ListedToken & { owner: string }, replacing?: SellerOrder): Promise<RecoveryOrder | undefined> {
  const books = orderMarketplaces(token.chainId);
  if (!books.length) throw new BookCheckFailed();
  return new Promise((resolve, reject) => {
    const reads = books.map(async (market) => {
      const slot = await readSlot(market, token);
      if (!slot || !sameAddress(slot.owner, token.owner) || slot.expiry <= BigInt(Math.floor(Date.now() / 1000))) return;
      if (replacing && !replacing.tradeId && sameAddress(market, replacing.marketplaceAddress) && slot.id === replacing.id.toLowerCase()) return;
      const order = recoveryOrder({ legacyOrder: {
        marketplaceAddress: market, orderId: slot.id, price: String(slot.price), expiresAt: String(slot.expiry),
      } }, token);
      if (!order) throw new BookCheckFailed();
      resolve(order);
    });
    void Promise.allSettled(reads).then((results) => {
      if (results.some((read) => read.status === "rejected")) reject(new BookCheckFailed());
      else resolve(undefined);
    });
  });
}

export async function orderGone(market: string, id: string, token: ListedToken & { owner: string }): Promise<boolean> {
  if (!isOrderMarketplace(token.chainId, market)) return false;
  const slot = await readSlot(market, token);
  return !slot || slot.id !== id.toLowerCase() || !sameAddress(slot.owner, token.owner);
}

/** `seller`'s order `id` of `token`, as `market`'s book holds it now, while it is open; null when the book holds it no more. Throws when that can't be told. */
export async function openOrder(market: string, id: string, seller: string, token: ListedToken): Promise<{ price: bigint; expiry: bigint } | null> {
  if (!isOrderMarketplace(token.chainId, market)) return null;
  const slot = await readSlot(market, token);
  const open = !!slot && slot.id === id.toLowerCase() && sameAddress(slot.owner, seller) && slot.expiry > BigInt(Math.floor(Date.now() / 1000));
  return open ? { price: slot.price, expiry: slot.expiry } : null;
}

async function stillOpen(order: RecoveryOrder, seller: string, token: ListedToken): Promise<boolean> {
  if (!sameToken(order, token) || !sameAddress(order.owner, seller)) return false;
  const open = await openOrder(order.marketplaceAddress, order.id, seller, token);
  return !!open && open.price.toString() === order.price && open.expiry.toString() === order.rawExpiry;
}

/** An order's expiry as its row shows it, in ms: a book holds seconds, or the milliseconds some clients wrote (from `MS_FROM` on). */
export const shownExpiry = (expiry: bigint): number => Number(expiry < MS_FROM ? expiry * 1000n : expiry);

/** The book's call that takes the token's order down, encoded. It names the token: whichever order the book holds for it comes down. */
export const cancelOrderCall = (token: Pick<ListedToken, "contractAddress" | "tokenId">): Hex =>
  encodeFunctionData({ abi: LEGACY_MARKETPLACE_ABI, functionName: "cancelOrder", args: [token.contractAddress as Hex, BigInt(token.tokenId)] });

/** The order that a receipt's logs say `book` took down for `seller`'s `token`, by its id; null when they name none. */
export function removedOrder(logs: readonly ReceiptLog[], book: string, seller: string, token: ListedToken): string | null {
  const [log] = parseEventLogs({ abi: LEGACY_MARKETPLACE_ABI, eventName: "OrderCancelled", logs: logs.filter((entry) => sameAddress(entry.address, book)) as unknown as Log[] })
    .filter(({ args }) => args.assetId === BigInt(token.tokenId) && sameAddress(args.nftAddress, token.contractAddress) && sameAddress(args.seller, seller));
  return log ? log.args.id.toLowerCase() : null;
}

export function orderRef(order: SellerOrder): ListingRef {
  return order.tradeId ? { kind: "trade", id: order.tradeId } : { kind: "order", id: order.id };
}

export function orderKey(order: SellerOrder): string {
  return [order.chainId, order.marketplaceAddress.toLowerCase(), order.tradeId ? "trade" : "order", order.tradeId || order.id].join(":");
}

/** Leaves out what this page already saw taken down (`dead`, by its id), even while the index still shows it. */
export function liveOrders(orders: SellerOrder[], dead: (id: string) => boolean, removed?: ListingRef | null): SellerOrder[] {
  return orders.filter((row) => !dead(orderRef(row).id) && !(removed && sameListing(orderRef(row), removed)));
}

/** The index may omit a still-open order on another marketplace. An empty book alone cannot prove the token is off sale. */
export async function fetchOwnListings(client: ShopClient, seller: string, token: ListedToken, recovery?: RecoveryOrder, signal?: AbortSignal): Promise<SellerOrder[]> {
  const { data, total } = await client.market.orders({
    network: isPolygon(token.chainId) ? "MATIC" : "ETHEREUM",
    contractAddress: token.contractAddress.toLowerCase(),
    tokenId: token.tokenId,
    owner: seller.toLowerCase(),
    status: "open",
    first: 100,
  }, { signal });
  const seen = new Set<string>();
  if (Number(total) !== data.length) throw new Error("Incomplete listings");
  for (const order of data) {
    if (!sameToken(order, token) || !sameAddress(order.owner, seller) || !order.id || order.status !== "open" || !order.marketplaceAddress ||
        !(order.tradeId ? marketplaceForTrade({ contract: order.marketplaceAddress, chainId: order.chainId }) : isOrderMarketplace(order.chainId, order.marketplaceAddress)) ||
        seen.has(orderKey(order))) throw new Error("Cannot verify listing");
    seen.add(orderKey(order));
  }
  if (!recovery) return data;
  // A raw expiry stored in milliseconds may already be hidden by the catalogue.
  const others = data.filter((order) => orderKey(order) !== orderKey(recovery));
  return await stillOpen(recovery, seller, token) ? [recovery, ...others] : others;
}

/** Whether the page has `token` on sale, but for a listing it saw cancelled (`dead`, by its id), which the index may still list for a while. */
export function showsOnSale(token: Pick<MyAsset, "isOnSale" | "listing">, dead: (id: string) => boolean): boolean {
  const id = token.listing && listingId(token.listing.tradeId, token.listing.orderId);
  return token.isOnSale && !(id && dead(id));
}

/** Whether `seller` has `token` on sale, read now, leaving out what this page saw cancelled (`dead`, by its id). Throws when that can't be told. */
export async function hasListing(client: ShopClient, seller: string, token: ListedToken, dead: (id: string) => boolean): Promise<boolean> {
  return (await fetchOwnListings(client, seller, token)).some((order) => !dead(order.tradeId || order.id));
}

export function sameOrder(a: SellerOrder, b: SellerOrder): boolean {
  return orderKey(a) === orderKey(b) && a.price === b.price && a.expiresAt === b.expiresAt;
}
