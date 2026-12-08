// PurchaseOffer is the server's decision for one line (src/shop/policy.rs). The UI renders it as-is and computes nothing it could trust itself.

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
  kind: AssetKind;
  sale: SaleKind;
  bundle: boolean;
  eligibility: Eligibility;
  quotes: Quote[];
  unavailable: { method: PaymentMethod; missing: MissingFact }[];
  settlement: { method: PaymentMethod; key: SettlementGroupKey }[];
  available: number | null;
  quotedAt: number;
  coupon?: OfferCoupon | null;
  splittable?: boolean;
};

export type OfferCoupon = { id: string; couponAddress: string; discountPpm: number };

export function offerQuote(offer: PurchaseOffer, method: PaymentMethod): Quote | null {
  return offer.quotes.find((q) => q.method === method) ?? null;
}

export function offerSettlementKey(offer: PurchaseOffer, method: PaymentMethod): SettlementGroupKey | null {
  return offer.settlement.find((s) => s.method === method)?.key ?? null;
}

export type ListingAcquisition = "trade" | "store";

export type CartListingRef = {
  tradeId?: string;
  acquisition?: ListingAcquisition;
  orderId?: string;
  rentalId?: string;
  name?: string;
  couponId?: string;
};

export type CartLineDisplay = {
  name: string;
  thumbnail?: string;
  category?: string;
  wearableCategory?: string;
  rarity?: string;
  creator?: string;
  urn?: string;
  href?: string;
  priceCredits?: number;
};

export type CartProvenance = { source?: string; outfitId?: string };

export type CartLine = {
  id: string;
  asset: AssetId;
  quantity: number;
  method: PaymentMethod | null;
  listing: CartListingRef;
  display: CartLineDisplay;
  provenance: CartProvenance;
  seen: PurchaseOffer | null;
  addedAt: number;
  available?: number | null;
};

export type GroupStatus = "idle" | "authorizing" | "submitted" | "pending" | "confirmed" | "failed" | "expired";

export type GroupFailure = {
  kind: "rejected" | "refused" | "reverted" | "error";
  message: string;
  switchTo?: number;
  feeFreeUnavailable?: boolean;
  feeFreeNote?: string;
};

export type GroupProgress = {
  keyId: string;
  key: SettlementGroupKey;
  lineIds: string[];
  status: GroupStatus;
  creditIds: string[];
  txHash: string | null;
  failure: GroupFailure | null;
  updatedAt: number;
  attempts: number;
};

export type PurchaseState = {
  id: string;
  account: string;
  groups: GroupProgress[];
  createdAt: number;
};

export type CartTotals = {
  credits: { quoted: UsdCents; charged: UsdCents };
  mana: ManaWei;
};
