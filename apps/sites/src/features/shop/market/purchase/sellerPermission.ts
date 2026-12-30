// Whether the seller of a listing still lets its marketplace take the token (`readSellerPermission`), for the two kinds of
// listing: a signed one, and an order kept on chain. It is read as a purchase opens and again before each of its requests.

import { decodeFunctionResult, encodeFunctionData, type Hex } from "viem";

import type { ChainReader } from "@dcl/one-ui/apps/shop/checkout/chain/rpc";
import { readSellerPermission, type PermissionReader, type SellerPermission } from "@dcl/one-ui/apps/shop/checkout/lib/sellerPermission";
import { listedTokens } from "@dcl/one-ui/apps/shop/checkout/purchase/sellerCheck";
import { LEGACY_MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import { orderIdOf } from "@shop/market/lib/sendIntent";
import type { ChainId } from "@shop/model/chain";
import { rpc, RpcError } from "../lib/rpc";
import type { Trade } from "../lib/trades";
import { ListingEndedError, SellerPermissionOffError, SellerPermissionUnreadError, type WaitOptions } from "../lib/tx";

/** The page's chain reads, as the shared checks of a listing take them. */
export const reader = {
  async blockNumber(chainId, signal) {
    const block = await rpc<unknown>(chainId, "eth_blockNumber", [], signal);
    if (typeof block !== "string" || !/^0x[0-9a-f]+$/i.test(block)) throw new RpcError("RPC eth_blockNumber answered no quantity", null);
    return BigInt(block);
  },
  callAt: (chainId, to, data, block, signal) => rpc<Hex>(chainId, "eth_call", [{ to, data }, `0x${block.toString(16)}`], signal),
  call: (chainId, to, data, signal) => rpc<Hex>(chainId, "eth_call", [{ to, data }, "latest"], signal),
} satisfies PermissionReader<ChainId> & Pick<ChainReader, "call">;

const within = (wait?: WaitOptions) => ({ ...(wait?.readTimeoutMs === undefined ? {} : { ms: wait.readTimeoutMs }), ...(wait?.sleep ? { sleep: wait.sleep } : {}) });

/** The order found on chain by the first check of a review: every later check of that review has to find the same one. */
export type OrderFound = { id?: string; seller?: string };

/**
 * An order kept on chain, as the buyer reviewed it. `id`: the one the page has, which is its marketplace's or only a name the
 * catalog gives it. `found`: the review's own, filled in by its first check.
 */
export type ReviewedOrder = { chainId: ChainId; marketplace: string; contractAddress: string; tokenId: string; price: bigint; id?: string; found?: OrderFound };

/** A listing that sells no token, but an item not minted yet, takes nothing from its seller: it needs no such permission. */
export async function tradeSellerPermission(trade: Pick<Trade, "chainId" | "contract" | "signer" | "sent">, wait?: WaitOptions): Promise<SellerPermission> {
  const tokens = listedTokens(trade);
  return tokens.length ? readSellerPermission(trade.chainId, tokens, reader, within(wait)) : "on";
}

/** The order's seller is the one its marketplace names, as of the block the permission is read at. */
export function orderSellerPermission(order: ReviewedOrder, wait?: WaitOptions): Promise<SellerPermission> {
  const { contractAddress, tokenId, marketplace, found = {} } = order;
  const reviewed = orderIdOf(order.id);
  const call = { abi: LEGACY_MARKETPLACE_ABI, functionName: "orderByAssetId" } as const;
  return readSellerPermission(
    order.chainId,
    async (callAt) => {
      const [id, seller, , price] = decodeFunctionResult({ ...call, data: await callAt(marketplace, encodeFunctionData({ ...call, args: [contractAddress as Hex, BigInt(tokenId)] })) });
      // Another order took its place, at the same price or not, or none did (it reads as zeros).
      if (price !== order.price || (reviewed !== null && id.toLowerCase() !== reviewed)) return "moved";
      found.id ??= id;
      found.seller ??= seller;
      if (id !== found.id || seller !== found.seller) return "moved";
      return [{ contractAddress, tokenId, seller, operator: marketplace }];
    },
    reader,
    within(wait),
  );
}

/** Throws unless the listing can be sold right now. */
export async function requireSellable(read: Promise<SellerPermission>): Promise<void> {
  const permission = await read;
  if (permission === "moved") throw new ListingEndedError();
  if (permission === "off") throw new SellerPermissionOffError();
  if (permission === "unread") throw new SellerPermissionUnreadError();
}
