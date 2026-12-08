// Mirrors the payment and settlement types of src/shop/types.rs and src/shop/policy.rs, in the serde
// forms those modules declare (`rename_all = "camelCase"`, internally tagged enums). MANA amounts are
// bigints here and decimal strings on the wire; model/wire.ts converts.

import type { EvmAddress } from "./address";
import { assetKey, type AssetId, type AssetKind, type ContractRef, type NameLabel } from "./asset";
import type { ChainId } from "./chain";
import type { PaymentMethod, Quote, Reason, WalletGuidance } from "./payment";

export type { MissingFact, PaymentMethod, Quote, Reason, WalletGuidance } from "./payment";
import type { ManaWei, UsdCents } from "./money";

export const PAYMENT_METHODS: readonly PaymentMethod[] = ["credits", "mana"];

export const MAX_CREDIT_LINES_PER_GROUP = 30;

export type SettlementCall =
  | { kind: "accept" }
  | { kind: "acceptWithCoupon" }
  | { kind: "storeBuy" }
  | { kind: "one"; asset: AssetId };

export type SettlementGroupKey = {
  method: PaymentMethod;
  chainId: ChainId;
  contract: EvmAddress;
  call: SettlementCall;
};

export type Session =
  | { kind: "signedOut" }
  | { kind: "web2"; account: EvmAddress }
  | { kind: "web3"; wallet: EvmAddress };

export const SIGNED_OUT: Session = { kind: "signedOut" };

export function hasWallet(session: Session): boolean {
  return session.kind === "web3";
}

export function sessionAccount(session: Session): EvmAddress | null {
  if (session.kind === "web2") return session.account;
  if (session.kind === "web3") return session.wallet;
  return null;
}

export const CREDIT_REASONS: readonly Reason[] = ["creditsFirst", "manaSecond", "signInForCredits"];

export type Eligibility = {
  allowed: PaymentMethod[];
  default: PaymentMethod | null;
  reasons: Reason[];
  guidance: WalletGuidance | null;
};

export type GroupTotal = { method: "credits"; quoted: UsdCents; charged: UsdCents } | { method: "mana"; amount: ManaWei };

export type SettlementGroup = {
  key: SettlementGroupKey;
  lines: number[];
  quotes: Quote[];
  total: GroupTotal;
  manaRemainderAllowed: boolean;
};

export function settlementKeyId(key: SettlementGroupKey): string {
  const call = key.call.kind === "one" ? `one:${assetKey(key.call.asset)}` : key.call.kind;
  return `${key.method}|${key.chainId}|${key.contract}|${call}`;
}

export function sameSettlementKey(a: SettlementGroupKey, b: SettlementGroupKey): boolean {
  return settlementKeyId(a) === settlementKeyId(b);
}

export type TradeCoupon = { contract: EvmAddress; discountPpm: number };

export type TradeAssetType = "erc20" | "usdPeggedMana" | "erc721" | "collectionItem" | { unsupported: number };

export type TradeAsset = { assetType: TradeAssetType; contract: EvmAddress; value: string };

export type SignedTrade = { venue: ContractRef; signer: EvmAddress; sent: TradeAsset[]; received: TradeAsset[] };

// Mirrors Rust's `types::Offer` variants; the UI renders the server's PurchaseOffer instead of building one.
export type Offer =
  | { kind: "storeMint"; venue: ContractRef; collection: EvmAddress; itemId: string; price: ManaWei }
  | { kind: "trade"; trade: SignedTrade; coupon: TradeCoupon | null }
  | { kind: "legacyOrder"; venue: ContractRef; nft: EvmAddress; tokenId: string; price: ManaWei }
  | {
      kind: "nameRegistration";
      label: NameLabel;
      registrar: ContractRef;
      manaVenue: ContractRef;
      creditsVenue: ContractRef;
      price: ManaWei;
    }
  | { kind: "rental"; venue: ContractRef; contract: EvmAddress; tokenId: string; price: ManaWei };

export function isLandKind(kind: AssetKind): boolean {
  return kind === "parcel" || kind === "estate" || kind === "rental";
}
