// The purchase model the Shop UI renders and the cart keeps. PurchaseOffer is the server's answer
// for one line: every field is a serde form of a src/shop/policy.rs value (the line's derived
// `Authoritative` kind and sale, `eligibility`, `quote` per offered method, the settlement key each
// method joins), so the UI renders what the server decided and computes nothing it could trust itself.

import type { AssetId, AssetKind, SaleKind } from "./asset";
import type { ManaWei, UsdCents } from "./money";
import type {
  Eligibility,
  MissingFact,
  PaymentMethod,
  Quote,
  SettlementGroupKey,
} from "./settlement";

export type PurchaseOffer = {
  asset: AssetId;
  /** `Authoritative::kind`, derived by the server from the registry and the index. */
  kind: AssetKind;
  /** `Authoritative::sale`, derived by the server from the decoded offer. */
  sale: SaleKind;
  /** Several assets in one signed trade. */
  bundle: boolean;
  /** `policy::eligibility` for the session that asked. */
  eligibility: Eligibility;
  /** `policy::quote` for each method the server could price. */
  quotes: Quote[];
  /** Methods the rule offers that cannot be priced right now (an outage), with the missing fact. */
  unavailable: { method: PaymentMethod; missing: MissingFact }[];
  /** The confirmation group each offered method settles in. */
  settlement: { method: PaymentMethod; key: SettlementGroupKey }[];
  /** Remaining mintable supply for a primary mint; null when unknown or not a mint. */
  available: number | null;
  /** When the server answered (epoch ms). */
  quotedAt: number;
  /** The creator coupon the quotes are discounted by: settlement must use this one, or the line is stale. */
  coupon?: OfferCoupon | null;
  /**
   * The credits node authorizes a Credits part for this line, the rest paid in MANA in the same call (`policy::split_price`):
   * a store mint or a listing paid in the chain's MANA, which this session may pay both ways. Absent: no split. A MANA quote
   * alone says nothing about it (a USD-pegged listing is quoted in MANA too).
   */
  splittable?: boolean;
  /**
   * From the server's MANA terms (`ManaExecution`): whether the buyer's own wallet pays the network fee. On Polygon that is
   * a sale the relay doesn't take: a legacy order, a rental, or a price below the relay's minimum. Absent: no MANA terms.
   */
  mana?: { nativeGasRequired: boolean };
};

/** The identity and economics of the coupon an offer was priced with. */
export type OfferCoupon = { id: string; couponAddress: string; discountPpm: number };

export function offerQuote(offer: PurchaseOffer, method: PaymentMethod): Quote | null {
  return offer.quotes.find((q) => q.method === method) ?? null;
}

export function offerSettlementKey(offer: PurchaseOffer, method: PaymentMethod): SettlementGroupKey | null {
  return offer.settlement.find((s) => s.method === method)?.key ?? null;
}

/** How a line is acquired, as upstream `ListingAcquisition` (absent means a trade). */
export type ListingAcquisition = "trade" | "store";

/** What identifies the listing a cart line buys, beyond the asset: never a price. */
export type CartListingRef = {
  tradeId?: string;
  acquisition?: ListingAcquisition;
  orderId?: string;
  rentalId?: string;
  /** A NAME registration's label. */
  name?: string;
  couponId?: string;
};

/** A rendering snapshot taken when the line was added; never a price authority. */
export type CartLineDisplay = {
  name: string;
  thumbnail?: string;
  category?: string;
  wearableCategory?: string;
  rarity?: string;
  creator?: string;
  urn?: string;
  href?: string;
  /** The credits price per unit the catalog showed when it was added: what the cart drawer shows. Never charged. */
  priceCredits?: number;
  /** Whether it is a smart wearable, when the catalog said so as it was added. */
  isSmart?: boolean;
};

/** Upstream `AddToCartSource` (first touch wins). */
export type CartProvenance = { source?: string; outfitId?: string };

export type CartLine = {
  /** Stable key: the asset plus the listing identity. */
  id: string;
  asset: AssetId;
  /** More than one only for a primary mint (an item ref); an existing token is unique. */
  quantity: number;
  /** The buyer's choice; null means the presentation default. Never rewritten by the app. */
  method: PaymentMethod | null;
  listing: CartListingRef;
  display: CartLineDisplay;
  provenance: CartProvenance;
  /** The last authoritative offer the buyer was shown, for revalidation diffs. */
  seen: PurchaseOffer | null;
  addedAt: number;
  /** A mint's remaining supply when it was added (the card's or the page's): the drawer's stepper cap. */
  available?: number | null;
};

/** idle -> authorizing -> submitted -> pending -> confirmed | failed | expired. */
export type GroupStatus = "idle" | "authorizing" | "submitted" | "pending" | "confirmed" | "failed" | "expired";

export type GroupFailure = {
  /**
   * rejected: the wallet declined, or a payment with no transaction ended unspent; refused: the server refused; reverted: its
   * transaction reverted, or can't buy any more (its credit expired unspent, its nonce went to another call, its listing
   * ended); error: anything else before a broadcast.
   */
  kind: "rejected" | "refused" | "reverted" | "error";
  /** Trying again now meets the same: only closing is offered. */
  final?: true;
  /** What it was buying is no longer available. */
  gone?: true;
  /** With `gone`: only its discount ended, and nothing of the purchase was sent, held or tried before. */
  discountEnded?: true;
  /** With `gone`: a credit was issued for it first, and it comes back on its own. */
  creditsHeld?: true;
  /** This try, or an earlier one of the same items, was handed to the wallet, which never said whether it sent it. */
  maybeSent?: true;
  message: string;
  /**
   * The network the buyer's own wallet must be on to send the purchase: set when the wallet's own
   * transaction found the wallet on another network.
   */
  switchTo?: number;
  /** With `switchTo`: the fee-free (relayed) way was tried first and couldn't run, so the wallet's own was its fallback. */
  feeFreeUnavailable?: boolean;
  /** With `feeFreeUnavailable`: why the fee-free way couldn't run, as the buyer reads it, when the relay said why (its daily limits). */
  feeFreeNote?: string;
};

/**
 * A MANA payment as it was signed for the relay. Sent again as is it can run at most once, since its signature names one
 * nonce: a group whose answer was lost, or whose transaction has no receipt, sends these bytes again, and no others, until
 * it ends.
 */
export type SignedPayment = {
  /** The contract it runs at, and the signed execution. */
  to: string;
  data: string;
  /** The meta-transaction nonce it names, in decimal. */
  nonce: string;
  /** A finalized block from before it was sent, in decimal: the chain is read from here. Null when none could be read. */
  fromBlock: string | null;
  /** When it first went to the relay, and when it last went and no answer came back (epoch ms). */
  firstSentAt: number;
  unansweredAt: number;
};

/** One confirmation group's progress inside a checkout. */
export type GroupProgress = {
  keyId: string;
  key: SettlementGroupKey;
  /** Cart line ids the group settles, in cart order. */
  lineIds: string[];
  status: GroupStatus;
  /** Credit salts authorized for the group (credits groups). */
  creditIds: string[];
  /** When its credit stops being spendable (unix seconds). Absent on a group stored by an older build. */
  creditExpiresAt?: number;
  /** When a check first saw its credit expired unspent, its expiry proven by the chain (epoch ms): the wait before the group ends counts from it. */
  creditOverAt?: number;
  txHash: string | null;
  failure: GroupFailure | null;
  /** Epoch ms of the last transition. */
  updatedAt: number;
  /** How many times the group was started; a resume increments it. */
  attempts: number;
  /** Names the attempt (random), so that two pages at the same count tell theirs apart. Absent before the first, and on a group stored by an older build. */
  attemptId?: string;
  /** Names the confirmation that started it (random), the same on each group of it. Absent on a group stored by an older build. */
  checkoutId?: string;
  /** Who was handed its payment last: the relay, or the buyer's wallet. Absent before a hand-off, and on a group stored by an older build. */
  sentBy?: "relay" | "wallet";
  /** The relayed MANA payment the group sent, kept until it ends. */
  payment?: SignedPayment;
};

export type PurchaseState = {
  id: string;
  /** Lowercase account the checkout belongs to. */
  account: string;
  groups: GroupProgress[];
  createdAt: number;
};

export type CartTotals = {
  credits: { quoted: UsdCents; charged: UsdCents };
  mana: ManaWei;
};
