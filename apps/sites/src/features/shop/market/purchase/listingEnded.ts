// Whether a listing is still the one the buyer confirmed, read from the chain right before each request of its purchase: an
// approval on Ethereum takes minutes, and the listing may be sold or taken down meanwhile. The contract refuses such a
// purchase anyway, after its network fee is paid.

import { landCategoryOf } from "@shop/land/contracts";
import { sameAddress } from "@shop/model/address";
import type { ChainId } from "@shop/model/chain";
import { ERC721_ABI, LEGACY_MARKETPLACE_ABI, MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import type { OnChainTrade } from "@shop/market/lib/sendIntent";
import { parseAbi, type Hex } from "viem";
import { readContract, rpc } from "../lib/rpc";
import { CANCELLED_SIGNATURES_ABI, tradeSignatureKeys } from "../lib/tradeSignatureKeys";
import { onChainTrade, TRADE_ASSET, type Trade } from "../lib/trades";
import { bounded, ListingEndedError } from "../lib/tx";

/** How long the chain has to answer: past it, the purchase goes on. */
const ANSWER_MS = 4_000;

const FINGERPRINT_ABI = parseAbi(["function verifyFingerprint(uint256 estateId, bytes fingerprint) view returns (bool)"]);

/** A read's answer, or null when it fails or doesn't come in time: then it proves nothing, and the contract has the last word. */
const said = <T>(read: Promise<unknown>, ms: number): Promise<T | null> => bounded(read as Promise<T>, ms).catch(() => null);

/** The newest block's time, in seconds: a listing runs out by the chain's clock, never by this device's. */
async function chainTime(chainId: ChainId): Promise<bigint> {
  const block = await rpc<{ timestamp: string }>(chainId, "eth_getBlockByNumber", ["latest", false]);
  return BigInt(block.timestamp);
}

const ownerOf = (chainId: ChainId, token: { contractAddress: string; tokenId: string }) =>
  readContract({ chainId, address: token.contractAddress, abi: ERC721_ABI, functionName: "ownerOf", args: [BigInt(token.tokenId)] });

/**
 * Whether an Estate still holds the parcels `fingerprint` stands for: the marketplaces refuse its sale otherwise. A signed
 * listing's contract (`_transferERC721` of decentraland/offchain-marketplace-contract) asks this of whatever was signed, so
 * one signed with no fingerprint, which the registry answers with false, can't be bought either.
 */
const sameParcels = (chainId: ChainId, estate: { contractAddress: string; tokenId: string }, fingerprint: Hex) =>
  readContract({ chainId, address: estate.contractAddress, abi: FINGERPRINT_ABI, functionName: "verifyFingerprint", args: [BigInt(estate.tokenId), fingerprint] });

/**
 * Throws once an on-chain order is over: sold, taken down, repriced, run out, its seller no longer holds the token, or it is an
 * Estate whose parcels are no longer the ones reviewed (`fingerprint`).
 */
export async function refuseEndedOrder(order: { chainId: ChainId; marketplace: string; contractAddress: string; tokenId: string; price: bigint; fingerprint?: Hex }, ms = ANSWER_MS): Promise<void> {
  const { chainId } = order;
  const [now, owner, same, slot] = await Promise.all([
    said<bigint>(chainTime(chainId), ms),
    said<string>(ownerOf(chainId, order), ms),
    order.fingerprint ? said<boolean>(sameParcels(chainId, order, order.fingerprint), ms) : null,
    said<readonly [string, string, string, bigint, bigint]>(
      readContract({ chainId, address: order.marketplace, abi: LEGACY_MARKETPLACE_ABI, functionName: "orderByAssetId", args: [order.contractAddress, BigInt(order.tokenId)] }),
      ms,
    ),
  ]);
  if (same === false) throw new ListingEndedError();
  if (!slot) return;
  // A slot with no order reads as zeros, its price too.
  const [, seller, , price, expiresAt] = slot;
  if (price !== order.price || (now !== null && expiresAt <= now) || (owner !== null && !sameAddress(owner, seller))) throw new ListingEndedError();
}

/**
 * The same for a signed listing: cancelled, by itself or with every other one of its seller or its contract, run out, its seller
 * no longer holds the token, or it is an Estate whose parcels are no longer the ones signed for. Its price is the one signed.
 */
export async function refuseEndedTrade(trade: Trade, buyer: string, ms = ANSWER_MS): Promise<void> {
  const { chainId } = trade;
  const listed = onChainTrade(trade, buyer) as unknown as OnChainTrade;
  const token = trade.sent.find((asset) => asset.assetType === TRADE_ASSET.ERC721);
  const parcels = token && landCategoryOf(token.contractAddress)?.category === "estate" ? listed.sent[trade.sent.indexOf(token)]!.extra : null;
  // Each on its own: one that proves the listing over does so whatever the others answer.
  const [now, owner, same, contractIndex, signerIndex, ...cancelled] = await Promise.all([
    said<bigint>(chainTime(chainId), ms),
    token ? said<string>(ownerOf(chainId, token), ms) : null,
    token && parcels !== null ? said<boolean>(sameParcels(chainId, token, parcels), ms) : null,
    said<bigint>(readContract({ chainId, address: trade.contract, abi: MARKETPLACE_ABI, functionName: "contractSignatureIndex" }), ms),
    said<bigint>(readContract({ chainId, address: trade.contract, abi: MARKETPLACE_ABI, functionName: "signerSignatureIndex", args: [trade.signer] }), ms),
    ...tradeSignatureKeys(listed, trade.contract, chainId).map((key) => said<boolean>(readContract({ chainId, address: trade.contract, abi: CANCELLED_SIGNATURES_ABI, functionName: "cancelledSignatures", args: [key] }), ms)),
  ]);
  const { contractSignatureIndex, signerSignatureIndex } = listed.checks;
  // Either one moves on when all that was signed before is cancelled at once.
  const passed = (contractIndex !== null && contractIndex !== contractSignatureIndex) || (signerIndex !== null && signerIndex !== signerSignatureIndex);
  if (cancelled.includes(true) || same === false || passed || (now !== null && listed.checks.expiration <= now) || (owner !== null && !sameAddress(owner, trade.signer))) throw new ListingEndedError();
}
