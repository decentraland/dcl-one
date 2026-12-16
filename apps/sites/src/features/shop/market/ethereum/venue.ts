// What an email account buys on Ethereum, from what the item page already holds for a browser wallet: a legacy order
// (an L1 resale, a LAND parcel, an Estate with the fingerprint read on open), a signed trade, or a NAME. From it come the
// venue the guard checks (`@shop/market/lib/sendIntent`), the key its records are kept under, and the reads that tell,
// before anything is sent, whether the venue would still sell: a cause is given only on positive evidence.
import { encodeAbiParameters, hashTypedData, keccak256, parseAbi, type Abi, type Hex } from "viem";

import type { ShopEthereumItem, ShopEthereumRefusal, ShopEthereumStep } from "@dcl/one-ui";
import { withCapHeadroom, type ManaWei } from "@shop/model/money";
import { landNetwork } from "@shop/land/contracts";
import { ASSET_TYPE } from "@shop/market/lib/intentParts";
import { ERC721_ABI, LEGACY_MARKETPLACE, manaToken, marketplaceForTrade } from "@shop/market/lib/contracts";
import { registrarAbi } from "@shop/names/name";
import type { EthereumChainId, EthereumPurchaseIntent, EthereumVenue, OnChainTrade } from "@shop/market/lib/sendIntent";
import { OFFCHAIN_MARKETPLACE_TYPES, onChainTrade, TRADE_ASSET, tradeDomain, type Trade } from "../lib/trades";
import { callAt, onceBlockIsThere, type Sleep } from "./chain";
import { onChain, type SendRecord } from "./records";

/** A legacy order as the item page holds it. */
export type LegacyOrderInput = { contractAddress: string; tokenId: string; price: string; chainId: number; marketplaceAddress?: string | null };

export type EthereumPurchase =
  /** `fingerprint`: an Estate's, read when its dialog opened (`readEstateFingerprint`); none for anything else. */
  | { kind: "legacy"; order: LegacyOrderInput; fingerprint?: Hex | null; item: ShopEthereumItem }
  /** `manaQuote`: the node's MANA quote for a USD-pegged trade, as the page holds it. */
  | { kind: "trade"; trade: Trade; manaQuote?: ManaWei | null; item: ShopEthereumItem }
  | { kind: "name"; name: string; item: ShopEthereumItem }
  /**
   * A token's purchase known only from the records this browser keeps of it, by their `key` (`keptPurchase`): its listing
   * is gone, or can't be read. It is followed to its end, never reviewed or sent.
   */
  | { kind: "kept"; key: string; item: ShopEthereumItem };

/** The chain a purchase settles on. */
export function purchaseChain(purchase: EthereumPurchase, buildChainId: EthereumChainId): number {
  switch (purchase.kind) {
    case "legacy":
      return purchase.order.chainId;
    case "trade":
      return purchase.trade.chainId;
    case "name":
      return buildChainId;
    case "kept":
      return Number(purchase.key.split(":")[0]);
  }
}

/** The one spelling of a purchase's key, from the page's purchase or from the intent's venue. */
const keyOf = {
  legacy: (chain: number, nft: string, tokenId: string) => `${chain}:legacy:${nft.toLowerCase()}:${decimalTokenId(tokenId)}`,
  trade: (chain: number, marketplace: string, signature: Hex) => `${chain}:trade:${marketplace.toLowerCase()}:${keccak256(signature)}`,
  name: (chain: number, name: string) => `${chain}:name:${name.toLowerCase()}`,
};

/** The key a purchase's records and state are kept under: the same item bought again is the same purchase. */
export function purchaseKey(purchase: EthereumPurchase, buildChainId: EthereumChainId): string {
  const chain = purchaseChain(purchase, buildChainId);
  switch (purchase.kind) {
    case "legacy":
      return keyOf.legacy(chain, purchase.order.contractAddress, purchase.order.tokenId);
    case "trade":
      return keyOf.trade(chain, purchase.trade.contract, purchase.trade.signature as Hex);
    case "name":
      return keyOf.name(chain, purchase.name);
    case "kept":
      return purchase.key;
  }
}

/** A token as a trade's record names it (`SendRecord.token`), in one spelling: the trade's key has only its signature. */
const tokenOf = (contract: string, tokenId: string) => `${contract.toLowerCase()}:${decimalTokenId(tokenId)}`;

/** What a record of `venue`'s purchase says of its token beyond its key. */
export const recordToken = (venue: EthereumVenue): { token?: string } => (venue.kind === "trade" ? { token: tokenOf(venue.nft.contract, venue.nft.tokenId.toString()) } : {});

/** Whether a record is of a purchase of this token on `chainId`, by an order or a trade. */
export function isOfToken(record: SendRecord, chainId: EthereumChainId, contract: string, tokenId: string): boolean {
  return record.purchase === keyOf.legacy(chainId, contract, tokenId) || (record.token === tokenOf(contract, tokenId) && onChain(record, chainId));
}

/** The same key from a confirmed intent, as the sender finds the purchase's records. */
export function intentPurchaseKey({ chainId, venue }: Pick<EthereumPurchaseIntent, "chainId" | "venue">): string {
  switch (venue.kind) {
    case "legacy":
      return keyOf.legacy(chainId, venue.nft, venue.tokenId.toString());
    case "trade":
      return keyOf.trade(chainId, venue.marketplace, venue.trade.signature);
    case "name":
      return keyOf.name(chainId, venue.name);
  }
}

/** A cause fits its step: a listing's for a purchase, the NAME's for a registration, none otherwise. */
export function pairedCause(cause: ShopEthereumRefusal | null, venue: EthereumVenue): ShopEthereumRefusal | null {
  if (cause === null) return null;
  if (venue.kind === "name") return cause === "name-taken" ? cause : null;
  return cause === "sold" || cause === "listing-ended" ? cause : null;
}

/**
 * A token id as the purchase key writes it, in decimal with no leading zeros, as the venue's `bigint` prints: the
 * page's spelling and the intent's then name the same purchase. One that is no decimal is kept as given (it has no
 * venue, so nothing is sent for it).
 */
export function decimalTokenId(id: string): string {
  return /^\d+$/.test(id) ? BigInt(id).toString() : id;
}

/** The step names the screens use: a NAME's purchase step is its registration. */
export function screenStep(purchase: EthereumPurchase, step: "approve" | "buy"): ShopEthereumStep {
  return step === "approve" ? "approve" : purchase.kind === "name" ? "register" : "buy";
}

/** Who takes the MANA once it is allowed, as the approve step names it. */
export function spenderLabel(purchase: EthereumPurchase): string {
  return purchase.kind === "name" ? "the NAMEs contract" : "the Marketplace";
}

/** The MANA a USD-pegged trade may take: the node's quote with the cap headroom the browser-wallet path allows. */
export const USD_PEGGED_HEADROOM_PCT = 105;

/**
 * The venue the guard checks, or null when the purchase can't be bought from here (another chain, a contract outside
 * the book, a USD-pegged trade without a quote, an Estate without its fingerprint, one known only from its records).
 * Built from the purchase and the account alone: nothing is read.
 */
export function venueOf(purchase: EthereumPurchase, account: string, chainId: EthereumChainId): EthereumVenue | null {
  if (purchaseChain(purchase, chainId) !== chainId) return null;
  switch (purchase.kind) {
    case "legacy": {
      const book = LEGACY_MARKETPLACE[chainId];
      const named = purchase.order.marketplaceAddress?.toLowerCase();
      if (!book || (named && named !== book.address.toLowerCase()) || !/^\d+$/.test(purchase.order.tokenId) || !/^\d+$/.test(purchase.order.price)) return null;
      const estate = purchase.order.contractAddress.toLowerCase() === landNetwork(chainId).estate.toLowerCase();
      const fingerprint = estate ? (purchase.fingerprint ?? null) : null;
      if (estate && fingerprint === null) return null;
      return {
        kind: "legacy",
        marketplace: book.address.toLowerCase(),
        nft: purchase.order.contractAddress.toLowerCase(),
        tokenId: BigInt(purchase.order.tokenId),
        price: BigInt(purchase.order.price),
        fingerprint,
      };
    }
    case "trade":
      return tradeVenue(purchase, account, chainId);
    case "name":
      return { kind: "name", controller: landNetwork(chainId).nameController.toLowerCase(), name: purchase.name };
    case "kept":
      return null;
  }
}

/** A signed trade's venue; null too when its amounts or its token id are no numbers. */
function tradeVenue(purchase: Extract<EthereumPurchase, { kind: "trade" }>, account: string, chainId: EthereumChainId): EthereumVenue | null {
  try {
    const market = marketplaceForTrade({ contract: purchase.trade.contract, chainId });
    const sent = purchase.trade.sent[0];
    const leg = purchase.trade.received[0];
    if (!market || !sent || sent.assetType !== TRADE_ASSET.ERC721 || !leg || !("amount" in leg)) return null;
    let manaCap: bigint;
    if (leg.assetType === TRADE_ASSET.ERC20) manaCap = BigInt(leg.amount);
    else {
      const quote = purchase.manaQuote ?? null;
      const capped = quote === null ? null : withCapHeadroom(quote, USD_PEGGED_HEADROOM_PCT);
      if (capped === null) return null;
      manaCap = capped;
    }
    const trade = onChainTrade(purchase.trade, account) as unknown as OnChainTrade;
    return { kind: "trade", marketplace: market.address.toLowerCase(), nft: { contract: sent.contractAddress.toLowerCase(), tokenId: BigInt(sent.tokenId) }, trade, manaCap };
  } catch {
    return null;
  }
}

const ESTATE_REGISTRY_ABI = parseAbi(["function verifyFingerprint(uint256 estateId, bytes fingerprint) view returns (bool)"]);
const LEGACY_ORDER_ABI = parseAbi([
  "function orderByAssetId(address nftAddress, uint256 assetId) view returns (bytes32 id, address seller, address nftAddress, uint256 price, uint256 expiresAt)",
]);
const TRADES_STATE_ABI = parseAbi([
  "function paused() view returns (bool)",
  "function cancelledSignatures(bytes32) view returns (bool)",
  "function signatureUses(bytes32) view returns (uint256)",
  "function contractSignatureIndex() view returns (uint256)",
  "function signerSignatureIndex(address) view returns (uint256)",
]);

/**
 * The keys a Decentraland marketplace may record a trade's uses and cancellation under, one per generation of the
 * contract: the signature's hash (the first), `keccak256(abi.encode(signer, keccak256(signature)))` (since the
 * contract keyed them per signer), and `keccak256(abi.encode(signer, digest))` on the EIP-712 digest of the trade (the
 * newest). A trade is recorded under one of them only, so reading all three always answers: a hit in any is the trade's.
 */
export function tradeSignatureKeys(trade: OnChainTrade, marketplace: string, chainId: EthereumChainId): Hex[] {
  const market = marketplaceForTrade({ contract: marketplace, chainId });
  const hashed = keccak256(trade.signature);
  const perSigner = (handle: Hex) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [trade.signer, handle]));
  const keys: Hex[] = [hashed, perSigner(hashed)];
  if (market) {
    const digest = hashTypedData({
      domain: tradeDomain(market),
      types: OFFCHAIN_MARKETPLACE_TYPES,
      primaryType: "Trade",
      message: {
        checks: {
          uses: trade.checks.uses,
          expiration: trade.checks.expiration,
          effective: trade.checks.effective,
          salt: trade.checks.salt,
          contractSignatureIndex: trade.checks.contractSignatureIndex,
          signerSignatureIndex: trade.checks.signerSignatureIndex,
          allowedRoot: trade.checks.allowedRoot,
          externalChecks: trade.checks.externalChecks,
        },
        sent: trade.sent.map((a) => ({ assetType: a.assetType, contractAddress: a.contractAddress, value: a.value, extra: a.extra })),
        received: trade.received.map((a) => ({ assetType: a.assetType, contractAddress: a.contractAddress, value: a.value, extra: a.extra, beneficiary: a.beneficiary })),
      },
    } as never);
    keys.push(perSigner(digest));
  }
  return keys;
}

/**
 * Whether the venue would still sell at `block`, apart from the allowance: `live`, or `ended` with the cause the reads
 * prove (null when they prove the listing can't be bought but not why), or `unknown` when a read failed. A cause names
 * only what the chain shows: `sold` when a trade's uses are spent, `listing-ended` when the listing is gone, cancelled,
 * expired, repriced or its seller no longer holds the token (or an Estate no longer has the composition reviewed),
 * `name-taken` when the registrar no longer has the NAME.
 */
export type VenueState = { kind: "live" } | { kind: "ended"; cause: ShopEthereumRefusal | null } | { kind: "unknown" };

export async function venueState(venue: EthereumVenue, chainId: EthereumChainId, block: bigint, nowMs: number, sleep: Sleep): Promise<VenueState> {
  // Any of the nodes behind the RPC may answer, and one that lags doesn't have the block yet.
  const at = (call: { address: string; abi: Abi; functionName: string; args?: readonly unknown[] }) => onceBlockIsThere(() => callAt(chainId, block, call as never), sleep);
  const nowSeconds = BigInt(Math.floor(nowMs / 1000));
  try {
    switch (venue.kind) {
      case "legacy": {
        const [, seller, , price, expiresAt] = (await at({
          address: venue.marketplace,
          abi: LEGACY_ORDER_ABI,
          functionName: "orderByAssetId",
          args: [venue.nft, venue.tokenId],
        })) as readonly [Hex, string, string, bigint, bigint];
        if (/^0x0{40}$/i.test(seller) || price !== venue.price || expiresAt <= nowSeconds) return { kind: "ended", cause: "listing-ended" };
        const owner = (await at({ address: venue.nft, abi: ERC721_ABI, functionName: "ownerOf", args: [venue.tokenId] })) as string;
        if (owner.toLowerCase() !== seller.toLowerCase()) return { kind: "ended", cause: "listing-ended" };
        if (venue.fingerprint === null) return { kind: "live" };
        const same = (await at({ address: venue.nft, abi: ESTATE_REGISTRY_ABI, functionName: "verifyFingerprint", args: [venue.tokenId, venue.fingerprint] })) as boolean;
        return same ? { kind: "live" } : { kind: "ended", cause: "listing-ended" };
      }
      case "trade": {
        const trade = venue.trade;
        const keys = tradeSignatureKeys(trade, venue.marketplace, chainId);
        const read = (functionName: "paused" | "contractSignatureIndex") => at({ address: venue.marketplace, abi: TRADES_STATE_ABI, functionName });
        const slot = (functionName: "cancelledSignatures" | "signatureUses") =>
          Promise.all(keys.map((key) => at({ address: venue.marketplace, abi: TRADES_STATE_ABI, functionName, args: [key] })));
        // An Estate still holds what its seller signed for: the marketplace refuses it otherwise.
        const whole =
          venue.nft.contract.toLowerCase() === landNetwork(chainId).estate.toLowerCase()
            ? at({ address: venue.nft.contract, abi: ESTATE_REGISTRY_ABI, functionName: "verifyFingerprint", args: [venue.nft.tokenId, trade.sent[0]!.extra] })
            : true;
        const [paused, cancelled, uses, contractIndex, signerIndex, owner, same] = (await Promise.all([
          read("paused"),
          slot("cancelledSignatures"),
          slot("signatureUses"),
          read("contractSignatureIndex"),
          at({ address: venue.marketplace, abi: TRADES_STATE_ABI, functionName: "signerSignatureIndex", args: [trade.signer] }),
          at({ address: venue.nft.contract, abi: ERC721_ABI, functionName: "ownerOf", args: [venue.nft.tokenId] }),
          whole,
        ])) as readonly [boolean, readonly boolean[], readonly bigint[], bigint, bigint, string, boolean];
        if (uses.some((used) => used >= trade.checks.uses)) return { kind: "ended", cause: "sold" };
        if (cancelled.some(Boolean) || contractIndex !== trade.checks.contractSignatureIndex || signerIndex !== trade.checks.signerSignatureIndex) {
          return { kind: "ended", cause: "listing-ended" };
        }
        if (trade.checks.expiration <= nowSeconds || owner.toLowerCase() !== trade.signer.toLowerCase() || !same) return { kind: "ended", cause: "listing-ended" };
        // A paused venue can't sell now, which says nothing of the listing itself.
        return paused ? { kind: "ended", cause: null } : { kind: "live" };
      }
      case "name": {
        const registrar = landNetwork(chainId).nameRegistrar;
        const available = (await at({ address: registrar, abi: registrarAbi, functionName: "available", args: [venue.name] })) as boolean;
        return available ? { kind: "live" } : { kind: "ended", cause: "name-taken" };
      }
    }
  } catch {
    return { kind: "unknown" };
  }
}

/**
 * Whether the venue takes MANA for a price in USD: it converts at the oracle's rate when the purchase is mined and takes
 * no maximum, so the allowance is all that holds it to the cap the review showed.
 */
export const isUsdPegged = (venue: EthereumVenue): boolean => venue.kind === "trade" && venue.trade.received[0]?.assetType === ASSET_TYPE.USD_PEGGED_MANA;

/** The book's MANA token on `chainId`, lowercase. */
export const ethereumMana = (chainId: EthereumChainId): string => manaToken(chainId).address.toLowerCase();
