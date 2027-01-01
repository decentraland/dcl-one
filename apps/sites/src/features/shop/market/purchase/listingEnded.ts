// Whether a listing is still the one the buyer confirmed, read from the chain right before each request of its purchase: an
// approval on Ethereum takes minutes, and the listing may be sold or taken down meanwhile. The contract refuses such a
// purchase anyway, after its network fee is paid.

import { signedSaleEnded } from "@dcl/one-ui/apps/shop/checkout/lib/listingEnded";
import { landCategoryOf } from "@shop/land/contracts";
import { sameAddress } from "@shop/model/address";
import type { ChainId } from "@shop/model/chain";
import { ERC721_ABI, LEGACY_MARKETPLACE_ABI } from "@shop/market/lib/contracts";
import type { OnChainTrade } from "@shop/market/lib/sendIntent";
import { SIGNATURES_ABI, tradeSignatureKeys } from "@shop/market/lib/signatureKeys";
import { seenThrough } from "@web-core/shop-rpc";
import { parseAbi, type Hex } from "viem";
import { readSince } from "../lib/readSince";
import { readContract, rpc } from "../lib/rpc";
import { onChainTrade, TRADE_ASSET, type Trade } from "../lib/trades";
import { bounded, ListingEndedError, TokenMovedError, type WaitOptions } from "../lib/tx";
import { reader } from "./sellerPermission";

/** How long the chain has to answer: past it, the purchase goes on. */
const ANSWER_MS = 4_000;

const FINGERPRINT_ABI = parseAbi(["function verifyFingerprint(uint256 estateId, bytes fingerprint) view returns (bool)"]);

const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** A read's answer, or null when it fails or doesn't come in time: then it proves nothing, and the contract has the last word. */
const said = <T>(read: Promise<unknown>, ms: number): Promise<T | null> => bounded(read as Promise<T>, ms).catch(() => null);

/** The newest block's time, in seconds: a listing runs out by the chain's clock, never by this device's. */
async function chainTime(chainId: ChainId): Promise<bigint> {
  const block = await rpc<{ timestamp: string }>(chainId, "eth_getBlockByNumber", ["latest", false]);
  return BigInt(block.timestamp);
}

const ownerOf = (chainId: ChainId, token: { contractAddress: string; tokenId: string }, block?: bigint) =>
  readContract({ chainId, address: token.contractAddress, abi: ERC721_ABI, functionName: "ownerOf", args: [BigInt(token.tokenId)], block });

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
 * The same for a signed listing: it ended (`signedSaleEnded`), its seller no longer holds the token, or it is an Estate whose
 * parcels are no longer the ones signed for. Its price is the one signed.
 */
export async function refuseEndedTrade(trade: Trade, buyer: string, ms = ANSWER_MS): Promise<void> {
  const { chainId } = trade;
  const listed = onChainTrade(trade, buyer) as unknown as OnChainTrade;
  const token = trade.sent.find((asset) => asset.assetType === TRADE_ASSET.ERC721);
  const parcels = token && landCategoryOf(token.contractAddress)?.category === "estate" ? listed.sent[trade.sent.indexOf(token)]!.extra : null;
  // Each on its own: one that proves the listing over does so whatever the others answer.
  const [ended, owner, same] = await Promise.all([
    signedSaleEnded(chainId, { marketplace: trade.contract, trades: [listed] }, reader, ms),
    token ? said<string>(ownerOf(chainId, token), ms) : null,
    token && parcels !== null ? said<boolean>(sameParcels(chainId, token, parcels), ms) : null,
  ]);
  if (ended || same === false || (owner !== null && !sameAddress(owner, trade.signer))) throw new ListingEndedError();
}

/**
 * What the chain proves of a signed offer that can't be accepted any more: `cancelled` by its bidder, or `over` for any other
 * reason (accepted, run out, or cancelled with everything its bidder had signed). Null while it doesn't say.
 */
export async function offerEnd(trade: Trade, ms = ANSWER_MS): Promise<"cancelled" | "over" | null> {
  const { chainId, contract } = trade;
  const signed = onChainTrade(trade, trade.signer) as unknown as OnChainTrade;
  if (!(await signedSaleEnded(chainId, { marketplace: contract, trades: [signed] }, reader, ms))) return null;
  const cancelled = await Promise.all(
    tradeSignatureKeys(signed, contract, chainId).map((key) => said<boolean>(readContract({ chainId, address: contract, abi: SIGNATURES_ABI, functionName: "cancelledSignatures", args: [key] }), ms)),
  );
  return cancelled.includes(true) ? "cancelled" : "over";
}

/** Between two reads of a token's owner: another node behind the same address may answer the second one. */
const OWNER_AGAIN_MS = 1_500;

/**
 * Throws once the chain says that `token` isn't `account`'s: the network would reject what it sends after its fee is paid. An
 * owner changes back and forth, and a node that lags still names the last one of a token just received. So none is read from
 * before the newest block this page knows of, and, as it may not know the one that brought the token, only two reads in a row
 * that name somebody else prove it, all within `ms`.
 */
export async function refuseMovedToken(token: { chainId: ChainId; contractAddress: string; tokenId: string }, account: string, wait?: WaitOptions, ms = ANSWER_MS): Promise<void> {
  const { chainId } = token;
  const elsewhere = async () => !sameAddress((await readSince(chainId, seenThrough(chainId) || undefined, (block) => ownerOf(chainId, token, block), ms, wait?.sleep)) as string, account);
  const moved = async () => {
    if (!(await elsewhere())) return false;
    await (wait?.sleep ?? pause)(OWNER_AGAIN_MS);
    return elsewhere();
  };
  if (await said<boolean>(moved(), ms)) throw new TokenMovedError();
}
