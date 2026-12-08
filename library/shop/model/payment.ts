import type { EvmAddress } from "./address";
import type { ChainId } from "./chain";
import type { ManaWei, UsdCents } from "./money";

export type PaymentMethod = "credits" | "mana";

export type Reason =
  | "creditsFirst"
  | "manaSecond"
  | "signInForCredits"
  | "secondarySale"
  | "landOrRental"
  | "notDecentralandItem"
  | "bundle"
  | "creditsChainUnsupported"
  | "unsupportedCombination";

export type WalletGuidance = {
  chainId: ChainId;
  nativeGasRequired: boolean;
  account: EvmAddress | null;
};

export type MissingFact = "contractRegistry" | "collectionItem" | "nameRegistry" | "manaUsdRate";

export type Quote = { method: "credits"; quoted: UsdCents } | { method: "mana"; amount: ManaWei };
