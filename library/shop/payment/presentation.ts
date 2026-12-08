import type { ManaWei, UsdCents } from "../model/money";
import type { MissingFact, PaymentMethod, Quote, Reason, WalletGuidance } from "../model/payment";

export type OptionState =
  | { kind: "ready" }
  | { kind: "signInRequired" }
  | { kind: "topUpRequired"; balance: UsdCents; required: UsdCents; short: UsdCents }
  | { kind: "insufficientMana"; balance: ManaWei; required: ManaWei; short: ManaWei }
  | { kind: "walletRequired" }
  | { kind: "unavailable"; missing: MissingFact | null; withheld?: boolean };

export type MixedPayment = { priceCents: UsdCents; creditsCents: UsdCents; credits: number; manaWei: ManaWei };

export type PaymentOptionView = {
  method: PaymentMethod;
  quote: Quote | null;
  charge: UsdCents | null;
  state: OptionState;
  mixed: MixedPayment | null;
};

export type InconsistencyCode =
  | "creditsOnRestricted"
  | "creditsQuoteOnRestricted"
  | "manaWithoutWallet"
  | "serverNarrower"
  | "defaultMismatch"
  | "saleIdentityMismatch"
  | "creditReasonOnRestricted"
  | "reasonsMismatch"
  | "guidanceMismatch"
  | "missingQuote"
  | "nonPositiveQuote"
  | "nothingOffered";

export type Inconsistency = { code: InconsistencyCode; asset: string; detail: string };

export type PaymentPresentation = {
  primary: PaymentMethod;
  options: PaymentOptionView[];
  guidance: WalletGuidance | null;
  reasons: Reason[];
  manaOnly: boolean;
  inconsistencies: Inconsistency[];
};
