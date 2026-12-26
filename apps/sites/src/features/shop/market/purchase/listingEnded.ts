// Whether a listing is still the one the buyer confirmed, read from the chain right before each request of its purchase: an
// approval on Ethereum takes minutes, and the listing may be sold or taken down meanwhile. The contract refuses such a
// purchase anyway, after its network fee is paid.

import { sameAddress } from "@shop/model/address";
import type { ChainId } from "@shop/model/chain";
import { ERC721_ABI, LEGACY_MARKETPLACE_ABI, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import type { OnChainTrade } from "@shop/market/lib/sendIntent";
import { parseAbi } from "viem";
import { readContract, rpc } from "../lib/rpc";
import { tradeSignatureKeys } from "../lib/tradeSignatureKeys";
import { onChainTrade, TRADE_ASSET, type Trade } from "../lib/trades";
import { bounded, ListingEndedError } from "../lib/tx";

/** How long the chain has to answer: past it, the purchase goes on. */
const ANSWER_MS = 4_000;

const CANCELLED_ABI = parseAbi(["function cancelledSignatures(bytes32) view returns (bool)"]);

/** A read's answer, or null when it fails or doesn't come in time: then it proves nothing, and the contract has the last word. */
const said = <T>(read: Promise<unknown>, ms: number): Promise<T | null> => bounded(read as Promise<T>, ms).catch(() => null);

/** The newest block's time, in seconds: a listing runs out by the chain's clock, never by this device's. */
async function chainTime(chainId: ChainId): Promise<bigint> {
  const block = await rpc<{ timestamp: string }>(chainId, "eth_getBlockByNumber", ["latest", false]);
  return BigInt(block.timestamp);
}

const ownerOf = (chainId: ChainId, token: { contractAddress: string; tokenId: string }) =>
  readContract({ chainId, address: token.contractAddress, abi: ERC721_ABI, functionName: "ownerOf", args: [BigInt(token.tokenId)] });

/** Throws once an on-chain order is over: sold, taken down, repriced, run out, or its seller no longer holds the token. */
export async function refuseEndedOrder(order: { chainId: ChainId; marketplace: string; contractAddress: string; tokenId: string; price: bigint }, ms = ANSWER_MS): Promise<void> {
  const { chainId } = order;
  const [now, owner, slot] = await Promise.all([
    said<bigint>(chainTime(chainId), ms),
    said<string>(ownerOf(chainId, order), ms),
    said<readonly [string, string, string, bigint, bigint]>(
      readContract({ chainId, address: order.marketplace, abi: LEGACY_MARKETPLACE_ABI, functionName: "orderByAssetId", args: [order.contractAddress, BigInt(order.tokenId)] }),
      ms,
    ),
  ]);
  if (!slot) return;
  // A slot with no order reads as zeros, its price too.
  const [, seller, , price, expiresAt] = slot;
  if (price !== order.price || (now !== null && expiresAt <= now) || (owner !== null && !sameAddress(owner, seller))) throw new ListingEndedError();
}

/** The same for a signed listing: cancelled, by itself or with every other one of its seller or its contract, run out, or its seller no longer holds the token. Its price is the one signed. */
export async function refuseEndedTrade(trade: Trade, buyer: string, ms = ANSWER_MS): Promise<void> {
  const { chainId } = trade;
  const listed = onChainTrade(trade, buyer) as unknown as OnChainTrade;
  const token = trade.sent.find((asset) => asset.assetType === TRADE_ASSET.ERC721);
  // Each on its own: one that proves the listing over does so whatever the others answer.
  const [now, owner, contractIndex, signerIndex, ...cancelled] = await Promise.all([
    said<bigint>(chainTime(chainId), ms),
    token ? said<string>(ownerOf(chainId, token), ms) : null,
    said<bigint>(readContract({ chainId, address: trade.contract, abi: MARKETPLACE_ABI, functionName: "contractSignatureIndex" }), ms),
    said<bigint>(readContract({ chainId, address: trade.contract, abi: MARKETPLACE_ABI, functionName: "signerSignatureIndex", args: [trade.signer] }), ms),
    ...tradeSignatureKeys(listed, trade.contract, chainId).map((key) => said<boolean>(readContract({ chainId, address: trade.contract, abi: CANCELLED_ABI, functionName: "cancelledSignatures", args: [key] }), ms)),
  ]);
  const { contractSignatureIndex, signerSignatureIndex } = listed.checks;
  // Either one moves on when all that was signed before is cancelled at once.
  const passed = (contractIndex !== null && contractIndex !== contractSignatureIndex) || (signerIndex !== null && signerIndex !== signerSignatureIndex);
  if (cancelled.includes(true) || passed || (now !== null && listed.checks.expiration <= now) || (owner !== null && !sameAddress(owner, trade.signer))) throw new ListingEndedError();
}
