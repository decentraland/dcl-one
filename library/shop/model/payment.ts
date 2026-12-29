import type { EvmAddress } from "./address";
import type { ChainId } from "./chain";
import type { ManaWei, UsdCents } from "./money";

export type PaymentMethod = "credits" | "mana";

/** Why one ticked option doesn't pay, where Credits and MANA together do. */
export const PAYS_ALONE = {
  credits: "Your Credits don't cover this on their own. Tick MANA too to pay the rest with it.",
  mana: "MANA can't pay for this on its own. Tick Credits too to pay part of it with them.",
} as const satisfies Record<PaymentMethod, string>;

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

/** For a session without a web3 wallet on a MANA-only purchase. It never suggests credits. */
export type WalletGuidance = {
  chainId: ChainId;
  nativeGasRequired: boolean;
  /** The signed-in account whose wallet to set up; null when signed out. */
  account: EvmAddress | null;
};

/** `chainEndpoint`: the node's endpoint for the line's chain, which has not answered. */
export type MissingFact = "contractRegistry" | "collectionItem" | "nameRegistry" | "manaUsdRate" | "chainEndpoint";

/**
 * `policy::Quote`: what one line costs in its chosen method. A USD-pegged trade's MANA quote also carries its USD price
 * (`usdCents`, the very cents its Credits quote is), which a wallet's signer holds the trade to; a price set in MANA
 * carries none.
 */
export type Quote = { method: "credits"; quoted: UsdCents } | { method: "mana"; amount: ManaWei; usdCents?: UsdCents };
