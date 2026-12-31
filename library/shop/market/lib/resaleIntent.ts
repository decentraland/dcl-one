// Which of an email account's confirmed intents its in-app signer signs only for the web Shop's reviewed resale operation
// (`dapps-shop-email-trading`), and which are paths that switch doesn't cover. The class is read from the intent itself,
// never from a label a screen gives it:
//
//  - a resale step: any marketplace's permission over a collection (`operatorGrant`), a listing of a token (a resale),
//    the cancellation of a signed trade that sends one ERC721 for the chain's MANA, or MANA priced in USD (a resale
//    listing), the cancellation of a token's on-chain order (`orderCancel`), and the acceptance of a signed offer on a token
//    (`offerAccept`);
//  - an existing path: a primary listing of a collection item, a bid, a transfer, a purchase, a NAME, and the
//    cancellation of a bid (MANA, or a price in USD, sent for one token or item) or of a primary listing (one collection item sent for MANA,
//    or MANA priced in USD);
//  - anything else is refused: a cancellation whose trade has no leg, more than one, or legs of another kind.
//
// Pure: no reads, no clock.

import type { Hex } from "viem";

import type { ChainId } from "../../model/chain";
import { manaToken, type ContractData } from "./contracts";
import { ASSET_TYPE, chainSalt, DOMAIN_TYPES, lower, mismatch, uint } from "./intentParts";
import type { OnChainTrade, OnChainTradeAsset } from "./sendIntent";
import type { OfferAcceptIntent, SigningIntent, TradeCancelIntent } from "./signingIntent";

/** One step of an email account's resale: the marketplace's permission, the old listing's cancellation, the new listing, or an offer's acceptance. */
export type ResaleStep = "grant" | "cancel" | "list" | "accept";

/**
 * How the in-app signer treats a confirmed intent. `resale`: a step of a resale, on `contract` (the collection), of
 * `tokenId` (null for a permission, which covers the whole collection). `existing`: a path the switch doesn't cover.
 */
export type IntentClass = { kind: "existing" } | { kind: "resale"; step: ResaleStep; chainId: ChainId; contract: string; tokenId: bigint | null };

const EXISTING: IntentClass = { kind: "existing" };

// Read as the signer hashes it: a trade built by another screen may carry its numbers as decimal strings or numbers.
const assetType = (leg: OnChainTradeAsset) => uint(leg.assetType);

const isManaLeg = (leg: OnChainTradeAsset, chainId: ChainId, types: readonly bigint[]) => {
  const type = assetType(leg);
  return type !== null && types.includes(type) && lower(leg.contractAddress) === manaToken(chainId).address;
};

/** A cancellation's class, from the trade's legs: a bid, a primary listing, a resale listing, or none (refused). */
function cancelClass(intent: TradeCancelIntent): IntentClass {
  const { sent, received } = intent.trade;
  if (sent.length !== 1 || received.length !== 1) mismatch("intent");
  const [give] = sent as [OnChainTradeAsset];
  const [take] = received as [OnChainTradeAsset];
  // A bid: the chain's MANA, or a stored bid's price in USD, for one token or one item. The marketplace charges a price in
  // USD in MANA whatever address it was signed with.
  if ((assetType(give) === ASSET_TYPE.USD_PEGGED_MANA || isManaLeg(give, intent.chainId, [ASSET_TYPE.ERC20])) && (assetType(take) === ASSET_TYPE.ERC721 || assetType(take) === ASSET_TYPE.COLLECTION_ITEM)) return EXISTING;
  // A primary listing: one collection item for MANA, or MANA priced in USD.
  if (assetType(give) === ASSET_TYPE.COLLECTION_ITEM && isManaLeg(take, intent.chainId, [ASSET_TYPE.ERC20, ASSET_TYPE.USD_PEGGED_MANA])) return EXISTING;
  // A resale listing: one token for the chain's MANA, or MANA priced in USD.
  const tokenId = uint(give.value);
  if (assetType(give) === ASSET_TYPE.ERC721 && tokenId !== null && isManaLeg(take, intent.chainId, [ASSET_TYPE.ERC20, ASSET_TYPE.USD_PEGGED_MANA])) {
    return { kind: "resale", step: "cancel", chainId: intent.chainId, contract: lower(give.contractAddress), tokenId };
  }
  return mismatch("intent");
}

/** An acceptance's class: the token the offer takes. One that takes no single token is refused. */
function acceptClass(intent: OfferAcceptIntent): IntentClass {
  const [given, ...more] = intent.trade.received;
  const tokenId = given && assetType(given) === ASSET_TYPE.ERC721 ? uint(given.value) : null;
  if (!given || more.length > 0 || tokenId === null) return mismatch("intent");
  return { kind: "resale", step: "accept", chainId: intent.chainId, contract: lower(given.contractAddress), tokenId };
}

/** The class of `intent` for an email account's in-app signer. Throws `IntentMismatchError` for a cancellation or an acceptance of no known shape. */
export function intentClass(intent: SigningIntent): IntentClass {
  switch (intent.kind) {
    case "operatorGrant":
      return { kind: "resale", step: "grant", chainId: intent.chainId, contract: lower(intent.registry), tokenId: null };
    case "listing":
      if (intent.asset.kind !== "token") return EXISTING;
      return { kind: "resale", step: "list", chainId: intent.chainId, contract: lower(intent.asset.contract), tokenId: intent.asset.tokenId };
    case "tradeCancel":
      return cancelClass(intent);
    case "orderCancel":
      return { kind: "resale", step: "cancel", chainId: intent.chainId, contract: lower(intent.contract), tokenId: intent.tokenId };
    case "offerAccept":
      return acceptClass(intent);
    default:
      return EXISTING;
  }
}

export const TRADE_TYPES = {
  Trade: [
    { name: "checks", type: "Checks" },
    { name: "sent", type: "AssetWithoutBeneficiary[]" },
    { name: "received", type: "Asset[]" },
  ],
  Asset: [
    { name: "assetType", type: "uint256" },
    { name: "contractAddress", type: "address" },
    { name: "value", type: "uint256" },
    { name: "extra", type: "bytes" },
    { name: "beneficiary", type: "address" },
  ],
  AssetWithoutBeneficiary: [
    { name: "assetType", type: "uint256" },
    { name: "contractAddress", type: "address" },
    { name: "value", type: "uint256" },
    { name: "extra", type: "bytes" },
  ],
  Checks: [
    { name: "uses", type: "uint256" },
    { name: "expiration", type: "uint256" },
    { name: "effective", type: "uint256" },
    { name: "salt", type: "bytes32" },
    { name: "contractSignatureIndex", type: "uint256" },
    { name: "signerSignatureIndex", type: "uint256" },
    { name: "allowedRoot", type: "bytes32" },
    { name: "externalChecks", type: "ExternalCheck[]" },
  ],
  ExternalCheck: [
    { name: "contractAddress", type: "address" },
    { name: "selector", type: "bytes4" },
    { name: "value", type: "bytes" },
    { name: "required", type: "bool" },
  ],
} as const;

/**
 * The typed data `trade`'s signer signed on `venue`, the marketplace deployment the trade was made for: what its signature
 * is recovered from, to tell it is that signer's trade on that venue (`recoverTypedDataAddress`).
 */
export function signedTradeTypedData(trade: OnChainTrade, venue: ContractData) {
  const { checks } = trade;
  return {
    domain: { name: venue.name, version: venue.version, verifyingContract: venue.address as Hex, salt: chainSalt(venue.chainId) as Hex },
    types: { EIP712Domain: DOMAIN_TYPES, ...TRADE_TYPES },
    primaryType: "Trade" as const,
    message: {
      checks: {
        uses: checks.uses,
        expiration: checks.expiration,
        effective: checks.effective,
        salt: checks.salt,
        contractSignatureIndex: checks.contractSignatureIndex,
        signerSignatureIndex: checks.signerSignatureIndex,
        allowedRoot: checks.allowedRoot,
        externalChecks: checks.externalChecks,
      },
      sent: trade.sent.map(({ assetType, contractAddress, value, extra }) => ({ assetType, contractAddress, value, extra })),
      received: trade.received.map(({ assetType, contractAddress, value, extra, beneficiary }) => ({ assetType, contractAddress, value, extra, beneficiary })),
    },
  };
}
