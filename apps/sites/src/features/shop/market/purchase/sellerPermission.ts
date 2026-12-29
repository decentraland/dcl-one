// Whether the seller of a listing still lets its marketplace take the token (`readSellerPermission`), for the two kinds of
// listing: a signed one, and an order kept on chain. It is read as a purchase opens and again before each of its requests.

import { decodeFunctionResult, encodeFunctionData, type Hex } from "viem";

import { readSellerPermission, type PermissionReader, type SellerPermission } from "@dcl/one-ui/apps/shop/checkout/lib/sellerPermission";
import { listedTokens } from "@dcl/one-ui/apps/shop/checkout/purchase/sellerCheck";
import { LEGACY_MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import type { ChainId } from "@shop/model/chain";
import { rpc } from "../lib/rpc";
import type { Trade } from "../lib/trades";
import { ListingEndedError, SellerPermissionOffError, SellerPermissionUnreadError, type WaitOptions } from "../lib/tx";

const reader: PermissionReader<ChainId> = {
  blockNumber: async (chainId, signal) => BigInt(await rpc<string>(chainId, "eth_blockNumber", [], signal)),
  callAt: (chainId, to, data, block, signal) => rpc<Hex>(chainId, "eth_call", [{ to, data }, `0x${block.toString(16)}`], signal),
};

const within = (wait?: WaitOptions) => ({ ...(wait?.readTimeoutMs === undefined ? {} : { ms: wait.readTimeoutMs }), ...(wait?.sleep ? { sleep: wait.sleep } : {}) });

/** An order kept on chain, as the buyer reviewed it. `id`: the one its marketplace gave it, when the page knows it. */
export type ReviewedOrder = { chainId: ChainId; marketplace: string; contractAddress: string; tokenId: string; price: bigint; id?: string };

/** A listing that sells no token, but an item not minted yet, takes nothing from its seller: it needs no such permission. */
export async function tradeSellerPermission(trade: Pick<Trade, "chainId" | "contract" | "signer" | "sent">, wait?: WaitOptions): Promise<SellerPermission> {
  const tokens = listedTokens(trade);
  return tokens.length ? readSellerPermission(trade.chainId, tokens, reader, within(wait)) : "on";
}

const ORDER_ID = /^0x[0-9a-f]{64}$/i;

/** The order's seller is the one its marketplace names, as of the block the permission is read at. */
export function orderSellerPermission(order: ReviewedOrder, wait?: WaitOptions): Promise<SellerPermission> {
  const { contractAddress, tokenId, marketplace } = order;
  const call = { abi: LEGACY_MARKETPLACE_ABI, functionName: "orderByAssetId" } as const;
  return readSellerPermission(
    order.chainId,
    async (callAt) => {
      const [id, seller, , price] = decodeFunctionResult({ ...call, data: await callAt(marketplace, encodeFunctionData({ ...call, args: [contractAddress as Hex, BigInt(tokenId)] })) });
      // Another order took its place, at the same price or not, or none did (it reads as zeros).
      if (price !== order.price || (order.id !== undefined && ORDER_ID.test(order.id) && id.toLowerCase() !== order.id.toLowerCase())) return "moved";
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
