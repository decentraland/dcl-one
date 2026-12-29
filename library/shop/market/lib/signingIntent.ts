// What an account confirmed on a screen, for a signer that asks the account nothing (an email account's in-app wallet)
// to sign that and nothing else. A screen builds the intent from what it showed when the account confirmed; the signer
// reads the typed data it is about to sign and refuses it unless every field that moves an asset is the confirmed one:
//
//  - a `Trade` on one of Decentraland's off-chain marketplaces (a listing or a bid): exactly the confirmed item and
//    price, paid to the confirmed beneficiary, for the confirmed number of uses, expiring no later than confirmed,
//    open to anyone (no allow-list root) and with no external checks;
//  - a meta-transaction NFT transfer: exactly the confirmed token of the confirmed collection, from the account to the
//    confirmed recipient, by the confirmed call;
//  - a meta-transaction that lets a marketplace move every token the account holds of a collection
//    (`setApprovalForAll(operator, true)`): exactly the confirmed collection and the confirmed marketplace, one the chain
//    has deployed, signed by the account. Only an exact revocation (`false`) grants nothing, so it is signed without one.
//    The in-app wallet's own rule is narrower: it approves only the chain's current off-chain marketplace;
//  - a meta-transaction that cancels a signed trade (`cancelSignature`) on one of a Polygon chain's off-chain
//    marketplaces: exactly the one trade the account confirmed, read and matched before it confirmed, on the marketplace it
//    was signed for, by the account that signed it;
//  - a meta-transaction that takes an on-chain order down (`cancelOrder`) from one of a Polygon chain's order books: exactly
//    the confirmed token's, on the confirmed book. The call names the token and never the order, so the screen reads which
//    order the book holds before it signs, and which one came down from the receipt;
//  - a meta-transaction that accepts a signed offer (`accept`) on one of a Polygon chain's off-chain marketplaces: exactly
//    the one offer the account confirmed, which pays it the chain's MANA for one token of its own that goes to the bidder;
//  - a purchase (a mint, a listing bought, paid with Credits, MANA or both) or a NAME bought with Credits: what
//    `purchaseIntent.ts` reads.
//
// `boundKind` names the typed data that may be signed only against an intent, so the signer can refuse it when none was
// given. The checks are pure: no reads, no clock.

import { decodeFunctionData, encodeFunctionData, parseAbi, type Hex } from "viem";

import { isPolygon, type ChainId } from "../../model/chain";
import { collectionV2, deployedOffChainMarketplaces, ERC721_ABI, LEGACY_MARKETPLACE_ABI, manaToken, MARKETPLACE_ABI, orderBook } from "./contracts";
import {
  ADDRESS,
  ASSET_TYPE,
  chainSalt,
  DOMAIN_FIELDS,
  DOMAIN_TYPES,
  emptyBytes,
  hasExactly,
  isRecord,
  lower,
  mismatch,
  readMetaTransaction,
  sameFields,
  uint,
  WORD,
  ZERO_ADDRESS,
  ZERO_WORD,
  type IntentAsset,
} from "./intentParts";
import { checkName, checkPurchase, isCreditedPublication, PURCHASE_SELECTORS, type NameIntent, type PurchaseIntent } from "./purchaseIntent";
import { checkRental, type RentalIntent } from "./rentalIntent";
import type { OnChainTrade } from "./sendIntent";

export { IntentMismatchError, type IntentAsset, type MismatchReason } from "./intentParts";
export type { NameIntent, PurchaseIntent, PurchaseUnit } from "./purchaseIntent";
export type { RentalIntent } from "./rentalIntent";

/** What the trade receives: MANA, MANA priced in USD (wei of USD), or nothing (a free item). */
export type IntentPrice = { kind: "mana"; wei: bigint } | { kind: "usdPegged"; wei: bigint } | { kind: "free" };

export type ListingIntent = {
  kind: "listing";
  /** The account that signs, lowercase. */
  account: string;
  chainId: ChainId;
  asset: IntentAsset;
  price: IntentPrice;
  /** Who is paid: the account, or the beneficiary a creator chose. Ignored for a free item. */
  beneficiary: string;
  uses: number;
  /** The latest expiry confirmed, in ms. */
  expiresAtMs: number;
};

export type BidIntent = {
  kind: "bid";
  account: string;
  chainId: ChainId;
  asset: IntentAsset;
  priceWei: bigint;
  expiresAtMs: number;
};

export type TransferIntent = {
  kind: "transfer";
  account: string;
  chainId: ChainId;
  /** The token's collection, lowercase. */
  contract: string;
  tokenId: bigint;
  /** The recipient, lowercase. */
  to: string;
  /** The call the screen sends it with, and the only one signed. The safe one is refused by a contract that can't receive it. */
  call: "safeTransferFrom" | "transferFrom";
};

export type OperatorGrantIntent = {
  kind: "operatorGrant";
  /** The account that grants, lowercase. */
  account: string;
  chainId: ChainId;
  /** The collection whose tokens the operator may move, lowercase. */
  registry: string;
  /**
   * The marketplace granted, lowercase: one of the chain's deployed off-chain marketplaces, the one the confirmed offer or
   * listing names. The in-app wallet's own rule approves only the current one.
   */
  operator: string;
};

export type TradeCancelIntent = {
  kind: "tradeCancel";
  /** The account that signed the trade, and cancels it, lowercase. */
  account: string;
  chainId: ChainId;
  /** The marketplace the trade was signed for, lowercase: one of the chain's deployed off-chain marketplaces. */
  venue: string;
  /**
   * The one trade cancelled, as `cancelSignature` takes it: built from the order read and matched before the account
   * confirmed, never from what a builder asks to sign later.
   */
  trade: OnChainTrade;
};

export type OrderCancelIntent = {
  kind: "orderCancel";
  /** The order's seller, who takes it down, lowercase. */
  account: string;
  chainId: ChainId;
  /** The book the order is on, lowercase: one of the chain's order marketplaces. */
  venue: string;
  /** The token whose order comes down, as `cancelOrder` names it: its collection, lowercase, and its id. */
  contract: string;
  tokenId: bigint;
};

export type OfferAcceptIntent = {
  kind: "offerAccept";
  /** The token's owner, who accepts and is paid, lowercase. */
  account: string;
  chainId: ChainId;
  /** The marketplace the offer was signed for, lowercase: one of the chain's deployed off-chain marketplaces. */
  venue: string;
  /**
   * The one offer accepted, as `accept` takes it (what it sends goes to `account`): built from the trade read and matched
   * before the account confirmed, never from what a builder asks to sign later.
   */
  trade: OnChainTrade;
};

export type SigningIntent = ListingIntent | BidIntent | TransferIntent | OperatorGrantIntent | TradeCancelIntent | OrderCancelIntent | OfferAcceptIntent | PurchaseIntent | NameIntent | RentalIntent;

const TRADE_TYPES = {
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

// The calls that move an NFT: `transferFrom`, both `safeTransferFrom` overloads, and ERC721CollectionV2's batch
// transfers. Each is signed only against an intent; an intent names one token, so a batch is never signed.
const TRANSFERS = parseAbi([
  "function transferFrom(address from, address to, uint256 tokenId)",
  "function safeTransferFrom(address from, address to, uint256 tokenId)",
  "function safeTransferFrom(address from, address to, uint256 tokenId, bytes data)",
  "function batchTransferFrom(address from, address to, uint256[] tokenIds)",
  "function safeBatchTransferFrom(address from, address to, uint256[] tokenIds, bytes data)",
]);
const TRANSFER_SELECTORS: ReadonlySet<string> = new Set(["0x23b872dd", "0x42842e0e", "0xb88d4fde", "0xf3993d11", "0x28cfbd46"]);
// The older Polygon venues' order, bid and purchase: MarketplaceV2's `createOrder` (both overloads), BidV2's `placeBid`
// (both overloads), and MarketplaceV2's `executeOrder` and `safeExecuteOrder`. A listing, a bid or a purchase, so never
// signed without an intent; and no intent describes them (the Shop lists, bids and buys on the off-chain marketplace and
// the store, and buys a legacy order only from a browser wallet, which sends it itself), so they are never signed at all.
const LEGACY_SELECTORS: ReadonlySet<string> = new Set(["0x6f652e1a", "0xa1ba444d", "0x81281be8", "0xac063725", "0xae7b0333", "0x9b214f77"]);
// `setApprovalForAll(address operator, bool approved)`. Any call with it is a grant but one: exactly a padded address and a
// false word, with nothing past them, which revokes and grants nothing.
const GRANT_SELECTOR = "0xa22cb465";
const EXACT_REVOCATION = /^0xa22cb4650{24}[0-9a-f]{40}0{64}$/;
// The off-chain marketplaces' `cancelSignature(Trade[])`. The CouponManager's `cancelSignature(Coupon[])` is another
// selector, and another contract: an email account never ends a discount (no meta-transaction there).
const CANCEL_SELECTOR = "0x6f773280";
// The order books' `cancelOrder(address nftAddress, uint256 assetId)`.
const ORDER_CANCEL_SELECTOR = "0x6a206137";

/**
 * Typed data signed only against an intent. `legacy`: an older venue's order, bid or purchase, which no intent signs.
 * `purchase`: a call that buys (`purchaseIntent.ts`), by its selector, whichever contract the domain names. `grant`: a call
 * that lets an operator move every token of a collection. `cancel`: a call that cancels signed trades, by its selector,
 * whichever contract the domain names. `orderCancel`: a call that takes an on-chain order down, by its selector too.
 * `rental`: a LAND offered for rent.
 */
export type BoundKind = "trade" | "transfer" | "legacy" | "purchase" | "grant" | "cancel" | "orderCancel" | "rental";

/**
 * The typed data must be signed only against an intent: a `Trade`, a rental's `Listing`, a meta-transaction whose call moves an NFT, one that
 * places an order, a bid or a purchase on an older venue (`legacy`, which no intent matches), one that buys, one that
 * grants an operator a collection, one that cancels signed trades, or one that takes an on-chain order down. A creator's publication paid with a credit buys
 * nothing and has no intent yet (`isCreditedPublication`).
 */
export function boundKind(typedData: unknown): BoundKind | null {
  if (!isRecord(typedData)) return null;
  if (typedData.primaryType === "Trade") return "trade";
  if (typedData.primaryType === "Listing") return "rental";
  if (typedData.primaryType === "MetaTransaction" && isRecord(typedData.message)) {
    for (const field of ["functionData", "functionSignature"]) {
      const call = typedData.message[field];
      if (typeof call !== "string") continue;
      const selector = call.slice(0, 10).toLowerCase();
      if (selector === GRANT_SELECTOR) {
        if (EXACT_REVOCATION.test(call.toLowerCase())) continue;
        return "grant";
      }
      if (selector === CANCEL_SELECTOR) return "cancel";
      if (selector === ORDER_CANCEL_SELECTOR) return "orderCancel";
      if (TRANSFER_SELECTORS.has(selector)) return "transfer";
      if (LEGACY_SELECTORS.has(selector)) return "legacy";
      if (PURCHASE_SELECTORS.has(selector)) return isCreditedPublication(typedData) ? null : "purchase";
    }
  }
  return null;
}

function checkTradeDomain(domain: unknown, chainId: ChainId): void {
  if (!hasExactly(domain, DOMAIN_FIELDS)) mismatch("domain");
  const venue = deployedOffChainMarketplaces(chainId).find((m) => m.address === lower(domain.verifyingContract));
  if (!venue || domain.name !== venue.name || domain.version !== venue.version || lower(domain.salt) !== chainSalt(chainId)) mismatch("domain");
}

function checkTradeTypes(types: unknown): void {
  if (!isRecord(types)) mismatch("types");
  // Wallets derive the domain's type from the domain when it is left out; written, it must be the domain's.
  if ("EIP712Domain" in types && !sameFields(types.EIP712Domain, DOMAIN_TYPES)) mismatch("types");
  const names = Object.keys(types).filter((name) => name !== "EIP712Domain");
  const expected = Object.keys(TRADE_TYPES);
  if (names.length !== expected.length) mismatch("types");
  for (const name of expected) {
    if (!sameFields(types[name], TRADE_TYPES[name as keyof typeof TRADE_TYPES])) mismatch("types");
  }
}

/** One asset of `sent` (no beneficiary) or `received` (with one), as the intent names it. */
function isAsset(value: unknown, asset: IntentAsset, beneficiary: string | null): boolean {
  const keys = beneficiary === null ? ["assetType", "contractAddress", "value", "extra"] : ["assetType", "contractAddress", "value", "extra", "beneficiary"];
  if (!hasExactly(value, keys)) return false;
  if (beneficiary !== null && lower(value.beneficiary) !== beneficiary) return false;
  if (lower(value.contractAddress) !== asset.contract.toLowerCase()) return false;
  if (asset.kind === "token") {
    const extra = asset.extra ?? "0x";
    const sameExtra = extra === "0x" ? emptyBytes(value.extra) : lower(value.extra) === extra.toLowerCase();
    return uint(value.assetType) === ASSET_TYPE.ERC721 && uint(value.value) === asset.tokenId && sameExtra;
  }
  return uint(value.assetType) === ASSET_TYPE.COLLECTION_ITEM && uint(value.value) === asset.itemId && emptyBytes(value.extra);
}

/** MANA (or MANA priced in USD) of exactly `wei`, to `beneficiary` (null: an asset sent, with none). */
function isMana(value: unknown, chainId: ChainId, assetType: bigint, wei: bigint, beneficiary: string | null): boolean {
  const keys = beneficiary === null ? ["assetType", "contractAddress", "value", "extra"] : ["assetType", "contractAddress", "value", "extra", "beneficiary"];
  if (!hasExactly(value, keys)) return false;
  if (beneficiary !== null && lower(value.beneficiary) !== beneficiary) return false;
  return (
    uint(value.assetType) === assetType &&
    lower(value.contractAddress) === manaToken(chainId).address &&
    uint(value.value) === wei &&
    emptyBytes(value.extra)
  );
}

function checkChecks(checks: unknown, uses: number, expiresAtMs: number): void {
  if (!hasExactly(checks, TRADE_TYPES.Checks.map((f) => f.name))) mismatch("checks");
  if (uint(checks.uses) !== BigInt(uses)) mismatch("uses");
  const expiration = uint(checks.expiration);
  if (expiration === null || expiration > BigInt(Math.floor(expiresAtMs / 1000))) mismatch("expiration");
  // Open to anyone, and no external condition the account never saw.
  const root = lower(checks.allowedRoot);
  if (!(root === ZERO_WORD || root === "0x" || root === "")) mismatch("allowedRoot");
  if (!Array.isArray(checks.externalChecks) || checks.externalChecks.length !== 0) mismatch("externalChecks");
  for (const field of ["effective", "contractSignatureIndex", "signerSignatureIndex"] as const) {
    if (uint(checks[field]) === null) mismatch("checks");
  }
  // The trade's own salt: one word, as the builders pad it. One intent signs one trade (intentProvider), so a confirmed
  // intent cannot sign the same terms again under another salt.
  if (typeof checks.salt !== "string" || !WORD.test(checks.salt)) mismatch("checks");
}

function checkTrade(intent: ListingIntent | BidIntent, typedData: Record<string, unknown>): void {
  checkTradeDomain(typedData.domain, intent.chainId);
  checkTradeTypes(typedData.types);
  const message = typedData.message;
  if (!hasExactly(message, ["checks", "sent", "received"])) mismatch("message");
  const { sent, received } = message;
  if (!Array.isArray(sent) || sent.length !== 1) mismatch("sent");
  if (!Array.isArray(received) || received.length !== 1) mismatch("received");
  const account = intent.account.toLowerCase();
  if (intent.kind === "listing") {
    checkChecks(message.checks, intent.uses, intent.expiresAtMs);
    if (!isAsset(sent[0], intent.asset, null)) mismatch("sent");
    const price = intent.price;
    const paid =
      price.kind === "free"
        ? isMana(received[0], intent.chainId, ASSET_TYPE.ERC20, 0n, ZERO_ADDRESS)
        : isMana(received[0], intent.chainId, price.kind === "mana" ? ASSET_TYPE.ERC20 : ASSET_TYPE.USD_PEGGED_MANA, price.wei, intent.beneficiary.toLowerCase());
    if (!paid) mismatch("received");
    return;
  }
  checkChecks(message.checks, 1, intent.expiresAtMs);
  if (!isMana(sent[0], intent.chainId, ASSET_TYPE.ERC20, intent.priceWei, null)) mismatch("sent");
  if (!isAsset(received[0], intent.asset, account)) mismatch("received");
}

function checkTransfer(intent: TransferIntent, typedData: Record<string, unknown>): void {
  if (!ADDRESS.test(intent.contract)) mismatch("intent");
  // The collection's own meta-transaction, as the transfer sender builds it: its call under `functionSignature`. The
  // domain's type, which the sender writes out, may also be left out for the wallet to derive, as a purchase's may.
  const { call: data } = readMetaTransaction(typedData, [collectionV2(intent.chainId, intent.contract)], () => "functionSignature", intent.chainId, intent.account, "derived");
  let decoded: ReturnType<typeof decodeFunctionData<typeof TRANSFERS>>;
  try {
    decoded = decodeFunctionData({ abi: TRANSFERS, data });
  } catch {
    mismatch("call");
  }
  // The confirmed call alone, as its flow sends it: no data a receiver could act on, and nothing past the three words.
  if (decoded.functionName !== intent.call || data.length !== 2 + 8 + 64 * 3) mismatch("call");
  const [from, to, tokenId] = decoded.args as unknown as readonly [string, string, bigint];
  if (lower(from) !== intent.account.toLowerCase() || lower(to) !== intent.to.toLowerCase() || tokenId !== intent.tokenId) mismatch("call");
}

function checkGrant(intent: OperatorGrantIntent, typedData: Record<string, unknown>): void {
  // Granted only to one of the chain's own off-chain marketplaces, on Polygon, where the account's collections live: an
  // offer signed on an older one is accepted there, so that one is granted. (An in-app wallet grants only the current one:
  // its signer's rule.)
  const operator = intent.operator.toLowerCase();
  if (!isPolygon(intent.chainId) || !ADDRESS.test(intent.registry) || !deployedOffChainMarketplaces(intent.chainId).some((m) => m.address === operator)) mismatch("intent");
  // Declared as the Shop's senders declare it, so the signer hashes exactly this domain.
  const { call } = readMetaTransaction(typedData, [collectionV2(intent.chainId, intent.registry)], () => "functionSignature", intent.chainId, intent.account, "declared");
  // The call the confirmation names, encoded here: any other bytes (another operator, a revocation, trailing data) differ.
  const expected = encodeFunctionData({ abi: ERC721_ABI, functionName: "setApprovalForAll", args: [intent.operator as Hex, true] });
  if (call !== expected.toLowerCase()) mismatch("call");
}

function checkCancel(intent: TradeCancelIntent, typedData: Record<string, unknown>): void {
  // Only a Polygon chain's off-chain marketplaces take a cancellation as a meta-transaction; an offer stays on the one it
  // was signed for when a newer one is deployed, so any deployed one is its venue.
  const venue = isPolygon(intent.chainId) ? deployedOffChainMarketplaces(intent.chainId).find((m) => m.address === lower(intent.venue)) : undefined;
  if (!venue) mismatch("venue");
  // The marketplace cancels only its signer's trade: one confirmed for another account is no confirmation of this one.
  if (!ADDRESS.test(intent.trade.signer) || lower(intent.trade.signer) !== intent.account.toLowerCase()) mismatch("intent");
  // Declared as the Shop's and the creators' senders declare it, so the signer hashes exactly this domain.
  const { call } = readMetaTransaction(typedData, [venue], () => "functionData", intent.chainId, intent.account, "declared");
  // The one confirmed trade, encoded here: another trade, a second one, or trailing data are other bytes.
  let expected: string;
  try {
    expected = encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "cancelSignature", args: [[intent.trade]] }).toLowerCase();
  } catch {
    mismatch("intent");
  }
  if (call !== expected) mismatch("call");
}

function checkOrderCancel(intent: OrderCancelIntent, typedData: Record<string, unknown>): void {
  // Only a Polygon chain's books take a cancellation as a meta-transaction, each under its own domain.
  const book = isPolygon(intent.chainId) ? orderBook(intent.chainId, intent.venue) : null;
  if (!book) mismatch("venue");
  if (!ADDRESS.test(intent.contract)) mismatch("intent");
  const { call } = readMetaTransaction(typedData, [book], () => "functionSignature", intent.chainId, intent.account, "declared");
  // The confirmed token's, encoded here: another token, another call or trailing data are other bytes.
  const expected = encodeFunctionData({ abi: LEGACY_MARKETPLACE_ABI, functionName: "cancelOrder", args: [intent.contract as Hex, intent.tokenId] });
  if (call !== expected.toLowerCase()) mismatch("call");
}

function checkOfferAccept(intent: OfferAcceptIntent, typedData: Record<string, unknown>): void {
  const venue = isPolygon(intent.chainId) ? deployedOffChainMarketplaces(intent.chainId).find((m) => m.address === lower(intent.venue)) : undefined;
  if (!venue) mismatch("venue");
  const account = intent.account.toLowerCase();
  const { signer, checks, sent, received } = intent.trade;
  // Someone else's offer, taken once, that anyone may take and that depends on nothing else.
  if (!ADDRESS.test(signer) || lower(signer) === account || uint(checks.uses) !== 1n) mismatch("intent");
  if (lower(checks.allowedRoot) !== ZERO_WORD || checks.allowedProof.length !== 0 || checks.externalChecks.length !== 0) mismatch("intent");
  // It pays the account the chain's MANA, and nothing else.
  const [paid] = sent;
  if (sent.length !== 1 || !paid || uint(paid.assetType) !== ASSET_TYPE.ERC20 || lower(paid.contractAddress) !== manaToken(intent.chainId).address) mismatch("sent");
  if (!((uint(paid.value) ?? 0n) > 0n) || !emptyBytes(paid.extra) || lower(paid.beneficiary) !== account) mismatch("sent");
  // It takes one token, with no fingerprint, for the bidder (the marketplace gives it to the signer when nobody is named).
  const [given] = received;
  if (received.length !== 1 || !given || uint(given.assetType) !== ASSET_TYPE.ERC721 || !ADDRESS.test(given.contractAddress) || uint(given.value) === null) mismatch("received");
  if (!emptyBytes(given.extra) || (lower(given.beneficiary) !== lower(signer) && lower(given.beneficiary) !== ZERO_ADDRESS)) mismatch("received");
  const { call } = readMetaTransaction(typedData, [venue], () => "functionData", intent.chainId, intent.account, "declared");
  // The one confirmed offer, encoded here: another one, a second one, a coupon or trailing data are other bytes.
  let expected: string;
  try {
    expected = encodeFunctionData({ abi: MARKETPLACE_ABI, functionName: "accept", args: [[intent.trade]] }).toLowerCase();
  } catch {
    mismatch("intent");
  }
  if (call !== expected) mismatch("call");
}

/**
 * Throws `IntentMismatchError` unless `typedData` is exactly what `intent` confirmed. A purchase may sign several calls,
 * each settling some of its units: the units this one settles, from those not in `spent`, are returned (none for the
 * other kinds, which sign once).
 */
export function checkSigningIntent(intent: SigningIntent, typedData: unknown, spent: ReadonlySet<number> = new Set()): number[] {
  if (!isRecord(typedData)) mismatch("kind");
  const kind = boundKind(typedData);
  switch (intent.kind) {
    case "transfer":
      if (kind !== "transfer") mismatch("kind");
      checkTransfer(intent, typedData);
      return [];
    case "purchase":
      if (kind !== "purchase") mismatch("kind");
      return checkPurchase(intent, typedData, spent);
    case "name":
      if (kind !== "purchase") mismatch("kind");
      checkName(intent, typedData);
      return [];
    case "operatorGrant":
      if (kind !== "grant") mismatch("kind");
      checkGrant(intent, typedData);
      return [];
    case "tradeCancel":
      if (kind !== "cancel") mismatch("kind");
      checkCancel(intent, typedData);
      return [];
    case "orderCancel":
      if (kind !== "orderCancel") mismatch("kind");
      checkOrderCancel(intent, typedData);
      return [];
    case "offerAccept":
      // An `accept` is a purchase by its selector, whichever side of the trade the account is on.
      if (kind !== "purchase") mismatch("kind");
      checkOfferAccept(intent, typedData);
      return [];
    case "rentalListing":
      if (kind !== "rental") mismatch("kind");
      checkRental(intent, typedData);
      return [];
    default:
      if (kind !== "trade") mismatch("kind");
      checkTrade(intent, typedData);
      return [];
  }
}
